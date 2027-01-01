// Time production startup stages on an authored live-shape store. Issue #248 step 1.
// Script-only: observes the existing admission stages and native pragma calls; changes no startup behaviour.
// Usage: node --import <loader> catalog-startup-stage-timings.js --root=<store-parent> [--out=<file>]
import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import Database from "better-sqlite3";
import { buildApp } from "../../../apps/api/src/app.js";
import { sha256File } from "../src/backup.js";
import { assertAuthoredStoreRoot } from "./backup-timing-path-guard.js";
import { assertCurrentUserStoreFile } from "../src/database.js";
import {
  assertCurrentStoreCheckpoint,
  openProductionApplicationStores,
  readProductionApplicationHandle,
} from "./catalog-production-application.js";

const args = Object.fromEntries(
  process.argv
    .slice(2)
    .filter((value) => value.startsWith("--"))
    .map((value) => {
      const [key, ...rest] = value.slice(2).split("=");
      return [key, rest.join("=") || "true"];
    }),
);
const root = resolve(args.root ?? "");
assert(args.root, "Expected --root=<authored store parent>");
assertAuthoredStoreRoot(root);
const built = JSON.parse(readFileSync(join(root, "build.json"), "utf8")) as {
  checkpoint: string;
  printings: number;
  lots: number;
  priceRows: number;
  legacyBytes: number;
  userBytes: number;
  checkpointSha256: string;
};
// Only the authored store's own checkpoint is opened, whatever build.json says.
const checkpoint = join(root, "store", "initialization.json");
assert.equal(resolve(built.checkpoint), checkpoint, "build.json checkpoint is not this authored store's");
assert.equal(await sha256File(checkpoint), built.checkpointSha256, "checkpoint changed since the store was built");
const legacyPath = join(root, "store", "components", "legacy-catalog.sqlite");
const stampPath = `${legacyPath}.verified.json`;
const stampBefore = existsSync(stampPath);
const stages: Record<string, { ms: number; count: number }> = {};
let activeStage = "startup-admission";
const observe = (stage: string, ms: number) => {
  const current = stages[stage] ?? { ms: 0, count: 0 };
  stages[stage] = { ms: current.ms + ms, count: current.count + 1 };
  // Admission runs after stamp cleanup and before its own timing callback.
  activeStage = stage === "stamp-cleanup" ? "startup-admission" : stage;
};
const outer: Record<string, number> = {};
const timed = async <T>(name: string, work: () => T | Promise<T>): Promise<T> => {
  const started = performance.now();
  try {
    return await work();
  } finally {
    outer[name] = performance.now() - started;
  }
};

// Per-connection native scan timings; the three main-process owners open in a fixed order.
const originalPragma = Database.prototype.pragma;
const scans: { owner: string; name: string; sql: string; ms: number }[] = [];
const userPath = join(dirname(checkpoint), "user.sqlite").toLowerCase();
Database.prototype.pragma = function (sql: string, ...rest: unknown[]) {
  const started = performance.now();
  try {
    return Reflect.apply(originalPragma, this, [sql, ...rest]);
  } finally {
    if (this.name.toLowerCase() === userPath && (sql === "integrity_check" || sql === "foreign_key_check"))
      scans.push({ owner: activeStage, name: this.name, sql, ms: performance.now() - started });
  }
};

function commit(): string | null {
  if (args.commit) return args.commit;
  try {
    const dot = statSync(".git").isDirectory() ? "" : readFileSync(".git", "utf8").trim();
    const gitdir = dot.startsWith("gitdir: ") ? resolve(dot.slice(8)) : resolve(".git");
    const common = existsSync(join(gitdir, "commondir"))
      ? resolve(gitdir, readFileSync(join(gitdir, "commondir"), "utf8").trim())
      : gitdir;
    const head = readFileSync(join(gitdir, "HEAD"), "utf8").trim();
    if (/^[a-f0-9]{40,64}$/u.test(head)) return head;
    const ref = head.replace(/^ref: /u, "");
    for (const base of [gitdir, common]) {
      const path = join(base, ref);
      if (existsSync(path)) return readFileSync(path, "utf8").trim();
    }
    const packed = readFileSync(join(common, "packed-refs"), "utf8");
    return packed.split("\n").find((line) => line.endsWith(` ${ref}`))?.split(" ")[0] ?? null;
  } catch {
    return null;
  }
}

const started = performance.now();
let app: Awaited<ReturnType<typeof buildApp>> | undefined;
let stores: Awaited<ReturnType<typeof openProductionApplicationStores>> | undefined;
let opened = false;
let timeToListen = 0;
try {
  assert.equal(process.env.SQLITE_USE_URI, "1", "Production immutable catalog URIs require SQLITE_USE_URI=1");
  await timed("store-admission", () => assertCurrentStoreCheckpoint(checkpoint));
  const handle = await timed("checkpoint", async () => readProductionApplicationHandle(checkpoint, await sha256File(checkpoint)));
  await timed("current-store-check", () => assertCurrentUserStoreFile(handle.userPath));
  stores = await timed("store-open", () =>
    openProductionApplicationStores(handle, undefined, undefined, { onPerformanceStage: observe }),
  );
  opened = true;
  app = await timed("app-build", () =>
    buildApp({
      catalogReadStore: stores!.reader,
      catalogWriteStore: stores!.writer,
      catalogMaintenanceStore: stores!.runtimeMaintenance,
      backupDirectory: join(root, "backups"),
      imageCacheDirectory: false,
      serveWeb: false,
    }),
  );
  await timed("listen", () => app!.listen({ host: "127.0.0.1", port: 0 }));
  timeToListen = performance.now() - started;
} catch (error) {
  console.error("Startup timing run failed", error);
  process.exitCode = 1;
} finally {
  Database.prototype.pragma = originalPragma;
  try {
    await app?.close();
  } catch (error) {
    console.error("App close failed", error);
  }
  try {
    if (opened) stores?.close();
  } catch (error) {
    console.error("Store close failed", error);
  }
}

// A stamped startup consumes its marker; a cold startup writes one for the next start.
const result = {
  format: "mtg-tool-startup-stage-timings-v1",
  scenario: args.scenario ?? (stampBefore ? "warm" : "cold"),
  commit: commit(),
  node: process.version,
  sqlite: String(new Database(":memory:").prepare("SELECT sqlite_version()").pluck().get()),
  betterSqlite3: JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8") as string).dependencies["better-sqlite3"],
  platform: `${process.platform}-${process.arch}`,
  store: { printings: built.printings, lots: built.lots, priceRows: built.priceRows, legacyBytes: built.legacyBytes, userBytes: built.userBytes, checkpointSha256: built.checkpointSha256 },
  stampBefore,
  stampAfter: existsSync(stampPath),
  timeToListen,
  stages: Object.fromEntries(Object.entries(stages).map(([name, value]) => [name, value.ms])),
  outer,
  scans,
  scansByOwner: Object.fromEntries(
    [...new Set(scans.map((scan) => scan.owner))].map((owner) => [
      owner,
      Object.fromEntries(scans.filter((scan) => scan.owner === owner).map((scan) => [scan.sql, scan.ms])),
    ]),
  ),
};
await writeFile(join(root, "last-run.json"), `${JSON.stringify(result, null, 2)}\n`);
if (args.out) await writeFile(resolve(args.out), `${JSON.stringify(result, null, 2)}\n`);
console.log(JSON.stringify(result));
