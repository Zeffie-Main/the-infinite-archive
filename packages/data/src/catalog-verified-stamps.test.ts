import { afterEach, describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  linkSync,
  lstatSync,
  readdirSync,
  renameSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { productionStampReuseAllowed } from "../scripts/catalog-production-application.js";
import { openCatalogFileGuard } from "./catalog-file-guard.js";
import { catalogSchemaSha256 } from "./catalog-reference-control.js";
import {
  catalogSequencesSha256,
  catalogTableDigest,
  createLegacyCatalogCache,
  legacyCatalogTables,
} from "./catalog-legacy-component.js";
import {
  catalogDeepVerifierVersion,
  catalogStampTempMaxAgeMs,
  catalogStampTempSafeAgeMs,
  cleanupCatalogStampTemps,
  fileCatalogVerificationStamps,
  GuardedCatalogFileCache,
  type CatalogVerificationIdentity,
  type CatalogVerificationStamps,
} from "./catalog-verified-files.js";

const sealFault = vi.hoisted(() => ({ fail: false, unsealFail: false }));
vi.mock("./catalog-stamp-seal.js", () => ({
  sealCatalogStamp: (value: string) => {
    if (sealFault.fail) throw new Error("seal unavailable");
    return value;
  },
  unsealCatalogStamp: (value: string) => {
    if (sealFault.unsealFail) throw new Error("unseal unavailable");
    return value;
  },
}));

const stampCleanupFailure = vi.hoisted(() => ({ fail: false, streams: 0, code: undefined as string | undefined }));
vi.mock("node:fs", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:fs")>();
  return {
    ...original,
    createReadStream: (...args: Parameters<typeof original.createReadStream>) => {
      stampCleanupFailure.streams++;
      return original.createReadStream(...args);
    },
    rmSync: (path: Parameters<typeof original.rmSync>[0], options?: Parameters<typeof original.rmSync>[1]) => {
      if (stampCleanupFailure.fail && String(path).includes(".verified.json.") && String(path).endsWith(".tmp"))
        throw Object.assign(new Error("stamp cleanup failed"), { code: stampCleanupFailure.code });
      return original.rmSync(path, options);
    },
  };
});

// The native Windows guard is replaced by a no-op fake: these tests cover the stamp, deep-worker and poison
// logic on any OS. Real file-sharing exclusion and lease behaviour still need verification on Windows.
process.env.SQLITE_USE_URI = "1";
const fakeGuard = () => ({ identity: "fake-guard", assertHeld() {}, close: vi.fn() });
const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const dispose of cleanup.splice(0)) dispose();
});

function sqliteFixture(corrupt = false) {
  const directory = mkdtempSync(join(tmpdir(), "ia181-stamp-")),
    path = join(directory, "catalog.sqlite");
  cleanup.unshift(() => rmSync(directory, { recursive: true, force: true }));
  const db = new Database(path);
  db.pragma("journal_mode = DELETE");
  db.exec("CREATE TABLE t(id INTEGER PRIMARY KEY, v TEXT); CREATE INDEX t_v ON t(v)");
  const insert = db.prepare("INSERT INTO t(v) VALUES(?)");
  db.transaction(() => {
    for (let i = 0; i < 4000; i++) insert.run(`value-${i * 7919}`);
  })();
  db.close();
  if (corrupt) {
    const bytes = readFileSync(path);
    for (let i = 3 * 4096 + 100; i < 3 * 4096 + 500; i++) bytes[i] = 0xff;
    writeFileSync(path, bytes);
  }
  return { directory, path };
}
function identityOf(path: string, extra: Partial<CatalogVerificationIdentity> = {}): CatalogVerificationIdentity {
  const bytes = readFileSync(path);
  return {
    path,
    format: "test-stamp",
    schemaVersion: 1,
    normalizationVersion: "test",
    runtimeVersion: process.version,
    sourceManifestSha256: "a".repeat(64),
    sha256: createHash("sha256").update(bytes).digest("hex"),
    sizeBytes: bytes.length,
    ...extra,
  };
}
function cache(
  verify: ConstructorParameters<typeof GuardedCatalogFileCache<string>>[0],
  options: ConstructorParameters<typeof GuardedCatalogFileCache<string>>[1],
) {
  const result = new GuardedCatalogFileCache<string>(verify, { openGuard: fakeGuard, ...options });
  cleanup.unshift(() => result.close());
  return result;
}
function legacyReceipt() {
  const { directory } = sqliteFixture(),
    path = join(directory, "legacy.sqlite");
  const db = new Database(path);
  for (const table of legacyCatalogTables) {
    const columns =
      table === "source_snapshots"
        ? "id TEXT, provider TEXT, feed TEXT, status TEXT"
        : table === "commander_catalog_fact_snapshots"
          ? "source_snapshot_id TEXT, fact_count INTEGER"
          : table === "commander_catalog_facts"
            ? "source_snapshot_id TEXT"
            : "id INTEGER";
    db.exec(`CREATE TABLE "${table}" (${columns})`);
  }
  db.exec(`CREATE TABLE catalog_components (component_id TEXT, component_kind TEXT, origin_schema_version INTEGER, origin_database_sha256 TEXT);
    CREATE TABLE catalog_component_sources (component_id TEXT, source_snapshot_id TEXT, original_status TEXT);
    CREATE TABLE legacy_catalog_heads (provider TEXT, feed TEXT, source_snapshot_id TEXT);
    CREATE TABLE conversion_copy_progress (id INTEGER); CREATE TABLE conversion_schema (singleton INTEGER, version INTEGER);
    INSERT INTO conversion_schema VALUES (1,1);
    INSERT INTO catalog_components VALUES ('legacy-baseline','legacy-baseline',15,'origin');`);
  const runtimeVersion = `${process.versions.node}/${String(db.prepare("SELECT sqlite_version()").pluck().get())}`;
  const schemaSha256 = catalogSchemaSha256(db),
    rows = legacyCatalogTables.map((table) => catalogTableDigest(db, table));
  const sequencesSha256 = catalogSequencesSha256(db);
  db.close();
  return {
    path,
    receipt: {
      identity: identityOf(path, {
        format: "mtg-tool-catalog-conversion-v1",
        normalizationVersion: "preserved-schema-15",
        runtimeVersion,
      }),
      schemaSha256,
      originDatabaseSha256: "origin",
      sourceSnapshotIds: [],
      rows,
      sequencesSha256,
    },
  };
}

describe("keys a refresh may reuse", () => {
  it("lists a finished full check, never a pending, stamp-only, failed or unguarded one", async () => {
    const { path } = sqliteFixture(),
      input = identityOf(path);
    let finish!: () => void;
    const pending = cache(
      () =>
        new Promise<string>((resolve) => {
          finish = () => resolve("ok");
        }),
      {},
    );
    const acquiring = pending.acquire(input);
    await vi.waitFor(() => expect(finish).toBeTypeOf("function"));
    expect(pending.verifiedKeys()).toEqual([]);
    finish();
    (await acquiring).release();
    expect(pending.verifiedKeys()).toHaveLength(1);

    const stamped = cache(async () => "ok", {
      stamps: { consume: () => true, save: () => {} },
      deepJob: { job: "sqlite-integrity" },
      deferBackground: true,
    });
    (await stamped.acquire(input)).release();
    expect(stamped.verifiedKeys()).toEqual([]);
    await stamped.verifyNow();
    expect(stamped.verifiedKeys()).toEqual(pending.verifiedKeys());

    const failed = cache(async () => {
      throw new Error("bad catalog");
    }, {});
    await expect(failed.acquire(input)).rejects.toThrow("bad catalog");
    expect(failed.verifiedKeys()).toEqual([]);

    let held = true;
    const lost = cache(async () => "ok", {
      openGuard: () => ({
        identity: "fake-guard",
        assertHeld() {
          if (!held) throw new Error("lost");
        },
        close() {},
      }),
    });
    (await lost.acquire(input)).release();
    held = false;
    expect(lost.verifiedKeys()).toEqual([]);
  });
});

describe("verified-stamp startup", () => {
  it("reports stamp matches without changing verification results", async () => {
    const { path } = sqliteFixture(),
      input = identityOf(path);
    for (const matched of [false, true]) {
      const seen: (boolean | undefined)[] = [],
        deepChecks: boolean[] = [];
      const subject = cache(
        async (_identity, _open, deep) => {
          deepChecks.push(deep);
          return "ok";
        },
        {
          stamps: { consume: () => matched, save: () => {} },
          deepJob: { job: "sqlite-integrity" },
          deferBackground: true,
          onStampResult: (value) => {
            seen.push(value);
            throw new Error("observer failure");
          },
        },
      );
      const lease = await subject.acquire(input);
      expect(lease.evidence).toBe("ok");
      expect(seen).toEqual([matched]);
      expect(deepChecks).toEqual([!matched]);
      lease.release();
      subject.close();
    }
    const unconsulted: (boolean | undefined)[] = [];
    const noJob = cache(async () => "ok", {
      onStampResult: (value) => {
        unconsulted.push(value);
      },
    });
    (await noJob.acquire(input)).release();
    expect(unconsulted).toEqual([undefined]);
    noJob.close();
  });

  it("schedules the first post-listen check promptly after a full verification", async () => {
    const { path } = sqliteFixture(),
      input = identityOf(path);
    const subject = cache(async () => "ok", {
      stamps: fileCatalogVerificationStamps(path),
      deepJob: { job: "sqlite-integrity" },
      deferBackground: true,
    });
    (await subject.acquire(input)).release();
    const timer = vi.spyOn(globalThis, "setTimeout");
    try {
      subject.startBackground();
      expect(timer.mock.calls.some((call) => call[1] === 5_000)).toBe(true);
    } finally {
      timer.mockRestore();
      subject.close();
    }
  });

  it("keeps a fully verified catalog usable when sealing is unavailable", async () => {
    const { path } = sqliteFixture(),
      input = identityOf(path);
    sealFault.fail = true;
    try {
      const subject = cache(async () => "ok", { stamps: fileCatalogVerificationStamps(path) });
      const lease = await subject.acquire(input);
      lease.assertHeld();
      expect(existsSync(`${path}.verified.json`)).toBe(false);
      lease.release();
      subject.close();
    } finally {
      sealFault.fail = false;
    }
  });

  it("cleans only old, unowned stamp temp names at startup", () => {
    const { path } = sqliteFixture();
    const prefix = `${path}.verified.json`;
    const old = `${prefix}.11111111-1111-4111-8111-111111111111.tmp`;
    const young = `${prefix}.22222222-2222-4222-8222-222222222222.tmp`;
    const live = `${prefix}.${process.pid}.33333333-3333-4333-8333-333333333333.tmp`;
    const unknown = `${prefix}.not-a-uuid.tmp`;
    for (const file of [old, young, live, unknown, prefix]) writeFileSync(file, "authored");
    const past = new Date(Date.now() - catalogStampTempSafeAgeMs - 10_000);
    for (const file of [old, live, unknown]) utimesSync(file, past, past);
    expect(cleanupCatalogStampTemps(path)).toBe(true);
    expect(existsSync(old)).toBe(false);
    for (const file of [young, live, unknown, prefix]) expect(readFileSync(file, "utf8")).toBe("authored");
  });

  it("reports failed cleanup and fully verifies without consuming the current stamp", async () => {
    const { path } = sqliteFixture();
    const input = identityOf(path),
      stamps = fileCatalogVerificationStamps(path);
    const warm = cache(async () => "ok", { stamps });
    (await warm.acquire(input)).release();
    warm.close();
    const temp = `${path}.verified.json.11111111-1111-4111-8111-111111111111.tmp`;
    const originalStamp = readFileSync(`${path}.verified.json`, "utf8");
    writeFileSync(temp, "authored");
    const past = new Date(Date.now() - catalogStampTempSafeAgeMs - 10_000);
    utimesSync(temp, past, past);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    stampCleanupFailure.fail = true;
    try {
      const allowed = cleanupCatalogStampTemps(path);
      expect(allowed).toBe(false);
      expect(warn).toHaveBeenCalled();
      expect(readFileSync(temp, "utf8")).toBe("authored");
      const verify = vi.fn(async () => "ok");
      const next = cache(verify, {
        stamps: fileCatalogVerificationStamps(path, allowed),
        deepJob: { job: "sqlite-integrity" },
      });
      (await next.acquire(input)).release();
      next.close();
      expect(verify.mock.calls[0][2]).toBe(true);
      expect(readFileSync(`${path}.verified.json`, "utf8")).toBe(originalStamp);
    } finally {
      stampCleanupFailure.fail = false;
      warn.mockRestore();
    }
  });
  describe("stamp temp cleanup guards", () => {
    const uuid = (n: number) =>
      `${String(n).repeat(8)}-${String(n).repeat(4)}-4${String(n).repeat(3)}-8${String(n).repeat(3)}-${String(n).repeat(12)}`;
    const age = (file: string, ms: number) => {
      const past = new Date(Date.now() - ms);
      utimesSync(file, past, past);
    };
    const owned = (path: string, ms: number) => {
      const file = `${path}.verified.json.4242.${uuid(5)}.tmp`;
      writeFileSync(file, "authored");
      age(file, ms);
      return file;
    };
    afterEach(() => vi.restoreAllMocks());

    it("deletes an aged pid temp whose owner is gone (ESRCH)", () => {
      const { path } = sqliteFixture();
      const file = owned(path, catalogStampTempSafeAgeMs + 10_000);
      vi.spyOn(process, "kill").mockImplementation(() => {
        throw Object.assign(new Error("gone"), { code: "ESRCH" });
      });
      expect(cleanupCatalogStampTemps(path)).toBe(true);
      expect(existsSync(file)).toBe(false);
    });

    it("keeps an aged pid temp when the owner check is not ESRCH (EPERM)", () => {
      const { path } = sqliteFixture();
      const file = owned(path, catalogStampTempSafeAgeMs + 10_000);
      vi.spyOn(process, "kill").mockImplementation(() => {
        throw Object.assign(new Error("denied"), { code: "EPERM" });
      });
      expect(cleanupCatalogStampTemps(path)).toBe(true);
      expect(readFileSync(file, "utf8")).toBe("authored");
    });

    it("removes a day-old pid temp with a warning even when the pid is alive (pid reuse)", () => {
      const { path } = sqliteFixture();
      const file = owned(path, catalogStampTempMaxAgeMs + 10_000);
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      vi.spyOn(process, "kill").mockImplementation(() => true);
      expect(cleanupCatalogStampTemps(path)).toBe(true);
      expect(existsSync(file)).toBe(false);
      expect(warn).toHaveBeenCalled();
    });

    it("skips hard-linked and symlinked temps", () => {
      const { path } = sqliteFixture();
      const linked = `${path}.verified.json.${uuid(6)}.tmp`;
      writeFileSync(linked, "authored");
      linkSync(linked, `${linked}.other`);
      age(linked, catalogStampTempSafeAgeMs + 10_000);
      const target = `${path}.target`;
      writeFileSync(target, "authored");
      const symlink = `${path}.verified.json.${uuid(7)}.tmp`;
      let symlinked = true;
      try {
        symlinkSync(target, symlink);
      } catch {
        symlinked = false; // Windows without symlink privilege
      }
      expect(cleanupCatalogStampTemps(path)).toBe(true);
      expect(readFileSync(linked, "utf8")).toBe("authored");
      if (symlinked) expect(lstatSync(symlink).isSymbolicLink()).toBe(true);
    });

    it("degrades to full verification instead of throwing on relative, dotted or foreign paths", () => {
      const root = dirname(sqliteFixture().path);
      mkdirSync(join(root, "components"));
      const component = join(root, "components", "legacy-catalog.sqlite");
      const legacy = (p: string) => ({ userPath: join(root, "user.sqlite"), legacy: { identity: { path: p } } });
      expect(productionStampReuseAllowed(legacy(component))).toBe(true);
      expect(productionStampReuseAllowed(legacy(relative(process.cwd(), component)))).toBe(true);
      expect(
        productionStampReuseAllowed(legacy(join(root, "components", "..", "components", "legacy-catalog.sqlite"))),
      ).toBe(true);
      expect(productionStampReuseAllowed(legacy(join(root, "elsewhere.sqlite")))).toBe(false);
    });

    it("treats a missing components directory as nothing to sweep", () => {
      expect(cleanupCatalogStampTemps(join(dirname(sqliteFixture().path), "absent", "legacy-catalog.sqlite"))).toBe(
        true,
      );
    });

    it("counts a temp that vanishes before deletion as success", () => {
      const { path } = sqliteFixture();
      const file = `${path}.verified.json.${uuid(8)}.tmp`;
      writeFileSync(file, "authored");
      age(file, catalogStampTempSafeAgeMs + 10_000);
      stampCleanupFailure.fail = true;
      stampCleanupFailure.code = "ENOENT";
      try {
        expect(cleanupCatalogStampTemps(path)).toBe(true);
      } finally {
        stampCleanupFailure.fail = false;
        stampCleanupFailure.code = undefined;
      }
    });
  });

  it("fully verifies once, stamps, then skips the deep half on the next start and re-runs it in a worker", async () => {
    const { path } = sqliteFixture(),
      input = identityOf(path),
      calls: boolean[] = [];
    let restarted!: GuardedCatalogFileCache<string>;
    const first = cache(
      async (_i, _o, deep) => {
        calls.push(deep);
        return "ok";
      },
      { stamps: fileCatalogVerificationStamps(path), deepJob: { job: "sqlite-integrity" } },
    );
    (await first.acquire(input)).release();
    first.close();
    expect(calls).toEqual([true]);
    expect(existsSync(`${path}.verified.json`)).toBe(true);

    const complete = new Promise<void>((resolve, reject) => {
      restarted = cache(
        async (_i, _o, deep) => {
          calls.push(deep);
          return "ok";
        },
        {
          stamps: fileCatalogVerificationStamps(path),
          deepJob: { job: "sqlite-integrity" },
          onDeepComplete: resolve,
          onDeepFailure: reject,
        },
      );
    });
    const lease = await restarted.acquire(input);
    expect(calls).toEqual([true, false]);
    await complete;
    lease.assertHeld();
    lease.release();
    restarted.close();
    let third!: GuardedCatalogFileCache<string>;
    const thirdComplete = new Promise<void>((resolve, reject) => {
      third = cache(
        async (_i, _o, deep) => {
          calls.push(deep);
          return "ok";
        },
        {
          stamps: fileCatalogVerificationStamps(path),
          deepJob: { job: "sqlite-integrity" },
          onDeepComplete: resolve,
          onDeepFailure: reject,
        },
      );
    });
    (await third.acquire(input)).release();
    await thirdComplete;
    expect(calls).toEqual([true, false, false]);
  }, 30_000);

  it("keeps the sealed marker across a code-only rebuild", async () => {
    const { path } = sqliteFixture(),
      input = identityOf(path),
      stamps = fileCatalogVerificationStamps(path),
      calls: boolean[] = [];
    for (const build of ["before", "after"]) {
      const rebuilt = cache(
        async (_identity, _open, deep) => {
          calls.push(deep);
          return build;
        },
        { stamps, deepJob: { job: "sqlite-integrity" } },
      );
      (await rebuilt.acquire(input)).release();
      rebuilt.close();
    }
    expect(calls).toEqual([true, false]);
  }, 30_000);

  it("skips the startup hash and poisons a lease when the background hash detects same-identity corruption", async () => {
    const { path } = sqliteFixture();
    const fixedTime = new Date(1700000000000);
    utimesSync(path, fixedTime, fixedTime);
    const input = identityOf(path),
      stamps = fileCatalogVerificationStamps(path);
    const first = cache(async () => "ok", { stamps, deepJob: { job: "sqlite-integrity" } });
    (await first.acquire(input)).release();
    first.close();
    const info = statSync(path),
      bytes = readFileSync(path);
    bytes[bytes.length - 1] ^= 1;
    writeFileSync(path, bytes);
    utimesSync(path, info.atime, info.mtime);
    expect(statSync(path).mtimeMs).toBe(info.mtimeMs);
    let report!: (error: Error) => void;
    const failed = new Promise<Error>((resolve) => {
      report = resolve;
    });
    const second = cache(async () => "ok", { stamps, deepJob: { job: "sqlite-integrity" }, onDeepFailure: report });
    const streams = stampCleanupFailure.streams,
      start = performance.now();
    const lease = await second.acquire(input);
    expect(stampCleanupFailure.streams).toBe(streams);
    expect(performance.now() - start).toBeLessThan(1000);
    expect((await failed).message).toContain("hash mismatch");
    expect(() => lease.assertHeld()).toThrow("deep verification failed");
    lease.release();
  }, 30_000);

  it("fails closed and releases the guard when a failed check's stamp cannot be retired", async () => {
    const { path } = sqliteFixture(true),
      input = identityOf(path);
    const guard = { identity: "guard", assertHeld() {}, close: vi.fn() };
    const stamps: CatalogVerificationStamps = { consume: () => true, save() {}, clear: () => false };
    let report!: (error: Error) => void;
    const failure = new Promise<Error>((resolve) => {
      report = resolve;
    });
    const subject = cache(async () => "ok", {
      stamps,
      deepJob: { job: "sqlite-integrity" },
      openGuard: () => guard,
      onDeepFailure: report,
    });
    const lease = await subject.acquire(input);
    expect((await failure).message).toContain("Cannot retire");
    expect(() => lease.assertHeld()).toThrow(/deep verification failed/u);
    lease.release();
    await vi.waitFor(() => expect(guard.close).toHaveBeenCalledOnce());
  }, 40_000);

  it("keeps a verified cache reusable after shutdown stops background work", async () => {
    const { path } = sqliteFixture(),
      input = identityOf(path),
      stamps = fileCatalogVerificationStamps(path);
    const warm = cache(async () => "ok", { stamps, deepJob: { job: "sqlite-integrity" } });
    (await warm.acquire(input)).release();
    warm.close();
    const failed = vi.fn();
    const subject = cache(async () => "ok", {
      stamps,
      deepJob: { job: "sqlite-integrity" },
      deferBackground: true,
      onDeepFailure: failed,
    });
    const lease = await subject.acquire(input);
    subject.startBackground();
    subject.stopBackground();
    const again = await subject.acquire(input);
    again.assertHeld();
    await subject.verifyNow();
    expect(failed).not.toHaveBeenCalled();
    again.release();
    lease.release();
  }, 30_000);

  it("keeps the stamp when shutdown cancels a running check", async () => {
    const { path } = sqliteFixture(),
      input = identityOf(path),
      stamps = fileCatalogVerificationStamps(path);
    const failed = vi.fn();
    const subject = cache(async () => "ok", { stamps, deepJob: { job: "sqlite-integrity" }, onDeepFailure: failed });
    (await subject.acquire(input)).release();
    const running = subject.verifyNow();
    subject.close();
    await expect(running).rejects.toThrow();
    expect(failed).not.toHaveBeenCalled();
    expect(existsSync(`${path}.verified.json`)).toBe(true);
    const verify = vi.fn(async () => "ok");
    const next = cache(verify, { stamps, deepJob: { job: "sqlite-integrity" } });
    (await next.acquire(input)).release();
    expect(verify.mock.calls[0][2]).toBe(false);
  }, 30_000);

  it("keeps a startup stamp while the background deep check runs and after shutdown stops it", async () => {
    const { path } = sqliteFixture(),
      input = identityOf(path),
      stamps = fileCatalogVerificationStamps(path);
    const warm = cache(async () => "ok", { stamps, deepJob: { job: "sqlite-integrity" } });
    (await warm.acquire(input)).release();
    warm.close();
    const failed = vi.fn();
    const subject = cache(async () => "ok", { stamps, deepJob: { job: "sqlite-integrity" }, onDeepFailure: failed });
    (await subject.acquire(input)).release();
    expect(subject.verificationRunning()).toBe(true);
    expect(existsSync(`${path}.verified.json`)).toBe(true);
    subject.stopBackground();
    await vi.waitFor(() => expect(subject.verificationRunning()).toBe(false));
    expect(failed).not.toHaveBeenCalled();
    expect(existsSync(`${path}.verified.json`)).toBe(true);
    const verify = vi.fn(async () => "ok");
    const next = cache(verify, { stamps, deepJob: { job: "sqlite-integrity" }, deferBackground: true });
    (await next.acquire(input)).release();
    expect(verify.mock.calls[0][2]).toBe(false);
  }, 30_000);

  it("saves the stamp again when the background deep check succeeds", async () => {
    const { path } = sqliteFixture(),
      input = identityOf(path),
      stamps = fileCatalogVerificationStamps(path);
    const warm = cache(async () => "ok", { stamps, deepJob: { job: "sqlite-integrity" } });
    (await warm.acquire(input)).release();
    warm.close();
    const save = vi.spyOn(stamps, "save");
    const next = cache(async () => "ok", { stamps, deepJob: { job: "sqlite-integrity" }, deferBackground: true });
    (await next.acquire(input)).release();
    save.mockClear();
    next.startBackground();
    await next.verifyNow();
    expect(save).toHaveBeenCalledOnce();
    expect(existsSync(`${path}.verified.json`)).toBe(true);
  }, 30_000);

  it.each([false, true])(
    "does not restart a completed deep pass on reads (startup stamp: %s)",
    async (stamped) => {
      const { path } = sqliteFixture(),
        input = identityOf(path),
        stamps = fileCatalogVerificationStamps(path);
      if (stamped) {
        const warm = cache(async () => "ok", { stamps, deepJob: { job: "sqlite-integrity" } });
        (await warm.acquire(input)).release();
        warm.close();
      }
      const completed = vi.fn(),
        failed = vi.fn();
      const subject = cache(async () => "ok", {
        stamps,
        deepJob: { job: "sqlite-integrity" },
        deferBackground: true,
        onDeepComplete: completed,
        onDeepFailure: failed,
      });
      (await subject.acquire(input)).release();
      subject.startBackground();
      await subject.verifyNow();
      for (let i = 0; i < 3; i++) {
        (await subject.acquire(input)).release();
        expect(subject.verificationRunning()).toBe(false);
      }
      expect(completed).toHaveBeenCalledOnce();
      expect(failed).not.toHaveBeenCalled();
      await subject.verifyNow();
      expect(completed).toHaveBeenCalledTimes(2);
    },
    30_000,
  );

  it("defers stamped background verification until the server starts", async () => {
    const { path } = sqliteFixture(),
      input = identityOf(path),
      stamps = fileCatalogVerificationStamps(path);
    const first = cache(async () => "ok", { stamps, deepJob: { job: "sqlite-integrity" } });
    (await first.acquire(input)).release();
    first.close();
    let done!: () => void;
    const complete = new Promise<void>((resolve) => {
      done = resolve;
    });
    const next = cache(async () => "ok", {
      stamps,
      deepJob: { job: "sqlite-integrity" },
      deferBackground: true,
      onDeepComplete: done,
    });
    const lease = await next.acquire(input);
    expect(next.verificationRunning()).toBe(false);
    next.startBackground();
    await complete;
    lease.assertHeld();
    lease.release();
  }, 30_000);

  it.skipIf(process.platform !== "win32")("rechecks swapped files even when their size and time match", async () => {
    const { path } = sqliteFixture(),
      input = identityOf(path),
      stamps = fileCatalogVerificationStamps(path);
    const calls: boolean[] = [];
    const verify = async (_identity: CatalogVerificationIdentity, _open: unknown, deep: boolean) => {
      calls.push(deep);
      return "ok";
    };
    const first = cache(verify, { stamps, deepJob: { job: "sqlite-integrity" }, openGuard: openCatalogFileGuard });
    (await first.acquire(input)).release();
    first.close();
    const info = statSync(path),
      replacement = `${path}.replacement`;
    copyFileSync(path, replacement);
    utimesSync(replacement, info.atime, info.mtime);
    renameSync(path, `${path}.original`);
    renameSync(replacement, path);
    const next = cache(verify, { stamps, deepJob: { job: "sqlite-integrity" }, openGuard: openCatalogFileGuard });
    (await next.acquire(input)).release();
    next.close();
    expect(calls).toEqual([true, true]);
  });

  it("rejects changed and truncated catalog bytes instead of reusing the old identity", async () => {
    for (const truncate of [false, true]) {
      const { path } = sqliteFixture();
      const input = identityOf(path),
        stamps = fileCatalogVerificationStamps(path);
      const first = cache(async () => "ok", { stamps, deepJob: { job: "sqlite-integrity" } });
      (await first.acquire(input)).release();
      first.close();
      const bytes = readFileSync(path);
      bytes[bytes.length - 1] ^= 1;
      writeFileSync(path, truncate ? bytes.subarray(0, bytes.length - 1) : bytes);
      const next = cache(async () => "ok", { stamps, deepJob: { job: "sqlite-integrity" } });
      await expect(next.acquire(input)).rejects.toThrow(truncate ? "size mismatch" : "hash mismatch");
      expect(existsSync(`${path}.verified.json`)).toBe(false);
    }
  });

  it("deduplicates manual verification and poisons an existing lease on a later hash failure", async () => {
    const { path } = sqliteFixture(),
      input = identityOf(path),
      stamps = fileCatalogVerificationStamps(path);
    const completed = vi.fn(),
      failed = vi.fn();
    const subject = cache(async () => "ok", {
      stamps,
      deepJob: { job: "sqlite-integrity" },
      onDeepComplete: completed,
      onDeepFailure: failed,
    });
    const lease = await subject.acquire(input);
    await Promise.all([subject.verifyNow(), subject.verifyNow()]);
    expect(completed).toHaveBeenCalledTimes(1);
    expect(subject.verificationRunning()).toBe(false);
    const bytes = readFileSync(path);
    bytes[bytes.length - 1] ^= 1;
    writeFileSync(path, bytes);
    await expect(subject.verifyNow()).rejects.toThrow("hash mismatch");
    expect(failed).toHaveBeenCalledOnce();
    expect(() => lease.assertHeld()).toThrow("deep verification failed");
    expect(existsSync(`${path}.verified.json`)).toBe(false);
    lease.release();
  }, 30_000);

  it("misses the stamp when one byte changes, the runtime changes or the verifier version differs", async () => {
    const { path } = sqliteFixture(),
      stamps = fileCatalogVerificationStamps(path),
      original = identityOf(path);
    const warm = cache(async () => "ok", { stamps });
    (await warm.acquire(original)).release();
    warm.close();
    const calls: boolean[] = [];
    const run = async (input: CatalogVerificationIdentity) => {
      const c = cache(
        async (_i, _o, deep) => {
          calls.push(deep);
          return "ok";
        },
        { stamps, deepJob: { job: "sqlite-integrity" } },
      );
      (await c.acquire(input)).release();
      c.close();
    };
    await run({ ...original, runtimeVersion: "other-runtime" });
    const flipped = readFileSync(path);
    flipped[5000] ^= 1;
    writeFileSync(path, flipped);
    await run(identityOf(path));
    expect(calls).toEqual([true, true]);
    const stampPath = `${path}.verified.json`,
      stamp = JSON.parse(readFileSync(stampPath, "utf8")) as { verifier: number; key: string };
    // The untouched receipt is accepted, so only the verifier version can explain the miss below.
    expect(stamps.consume(stamp.key)).toBe(true);
    writeFileSync(stampPath, JSON.stringify({ ...stamp, verifier: catalogDeepVerifierVersion + 1 }));
    expect(stamps.consume(stamp.key)).toBe(false);
  });

  async function missChangedProofKey(change: Partial<CatalogVerificationIdentity>) {
    const { path } = sqliteFixture(),
      stamps = fileCatalogVerificationStamps(path),
      original = identityOf(path);
    const warm = cache(async () => "ok", { stamps });
    (await warm.acquire(original)).release();
    warm.close();
    const verify = vi.fn(async () => "ok");
    const next = cache(verify, { stamps, deepJob: { job: "sqlite-integrity" } });
    (await next.acquire({ ...original, ...change })).release();
    next.close();
    expect(verify.mock.calls[0][2]).toBe(true);
  }

  it.each([
    ["format", { format: "other-format" }],
    ["schema version", { schemaVersion: 2 }],
    ["normalization version", { normalizationVersion: "other-normalization" }],
    ["source manifest", { sourceManifestSha256: "b".repeat(64) }],
  ] satisfies [string, Partial<CatalogVerificationIdentity>][])(
    "misses the stamp when only the proof key's %s changes",
    async (_field, change) => missChangedProofKey(change),
  );

  it("refuses a stamp with a different envelope format despite a matching receipt", async () => {
    const { path } = sqliteFixture(),
      stamps = fileCatalogVerificationStamps(path),
      input = identityOf(path);
    const warm = cache(async () => "ok", { stamps });
    (await warm.acquire(input)).release();
    warm.close();
    const stampPath = `${path}.verified.json`,
      stamp = JSON.parse(readFileSync(stampPath, "utf8")) as { format: string; key: string };
    expect(stamps.consume(stamp.key)).toBe(true);
    writeFileSync(stampPath, JSON.stringify({ ...stamp, format: "other-stamp-format" }));
    expect(stamps.consume(stamp.key)).toBe(false);
  });

  it("still rejects bytes that differ from the identity even when a stamp exists", async () => {
    const { path } = sqliteFixture(),
      stamps = fileCatalogVerificationStamps(path),
      input = identityOf(path);
    const warm = cache(async () => "ok", { stamps });
    (await warm.acquire(input)).release();
    warm.close();
    const bytes = readFileSync(path);
    bytes[6000] ^= 1;
    writeFileSync(path, bytes);
    const verify = vi.fn(async () => "ok");
    await expect(cache(verify, { stamps }).acquire(input)).rejects.toThrow(/hash mismatch/u);
    expect(verify).not.toHaveBeenCalled();
  });

  it("fully verifies when the stamp is absent, malformed, copied from another file, or has different proof inputs", async () => {
    const { path } = sqliteFixture(),
      other = sqliteFixture().path,
      input = identityOf(path);
    const stamps = fileCatalogVerificationStamps(path),
      calls: boolean[] = [];
    expect(identityOf(other)).toMatchObject({ sha256: input.sha256, sizeBytes: input.sizeBytes });
    const run = async (context: string) => {
      const subject = cache(
        async (_i, _o, deep) => {
          calls.push(deep);
          return "ok";
        },
        { stamps, proofContext: context, deepJob: { job: "sqlite-integrity" } },
      );
      (await subject.acquire(input)).release();
      subject.close();
    };
    await run("receipt-a");
    writeFileSync(`${path}.verified.json`, "not json");
    await run("receipt-a");
    const otherCache = cache(async () => "ok", {
      stamps: fileCatalogVerificationStamps(other),
      proofContext: "receipt-a",
    });
    (await otherCache.acquire(identityOf(other))).release();
    otherCache.close();
    writeFileSync(`${path}.verified.json`, readFileSync(`${other}.verified.json`));
    await run("receipt-a");
    await run("receipt-b");
    expect(calls).toEqual([true, true, true, true]);
  });

  it("fails closed on an old unsealed marker or an unreadable seal", async () => {
    const { path } = sqliteFixture(),
      input = identityOf(path),
      stamps = fileCatalogVerificationStamps(path),
      calls: boolean[] = [];
    const warm = cache(async () => "ok", { stamps });
    (await warm.acquire(input)).release();
    warm.close();
    const stampPath = `${path}.verified.json`,
      saved = JSON.parse(readFileSync(stampPath, "utf8")) as { key: string };
    const run = async (currentStamps: CatalogVerificationStamps) => {
      const subject = cache(
        async (_identity, _open, deep) => {
          calls.push(deep);
          return "ok";
        },
        { stamps: currentStamps, deepJob: { job: "sqlite-integrity" } },
      );
      (await subject.acquire(input)).release();
      subject.close();
    };
    writeFileSync(
      stampPath,
      JSON.stringify({ format: "mtg-tool-catalog-verified-stamp-v1", verifier: 1, key: saved.key }),
    );
    await run(stamps);
    expect(calls).toEqual([true]);
    expect((JSON.parse(readFileSync(stampPath, "utf8")) as { format: string }).format).toBe(
      "mtg-tool-catalog-verified-stamp-v3",
    );
    sealFault.unsealFail = true;
    writeFileSync(stampPath, "foreign sealed bytes");
    try {
      await run({ ...stamps, save: () => {} });
      expect(calls).toEqual([true, true]);
      expect(existsSync(stampPath)).toBe(false);
    } finally {
      sealFault.unsealFail = false;
    }
  });

  it("poisons leases, clears the stamp and forces a full verify when the background deep check fails", async () => {
    const { path } = sqliteFixture(true),
      input = identityOf(path);
    const calls: boolean[] = [];
    let stamped = true;
    const consume = vi.fn(() => {
      stamped = false;
      return true;
    });
    const stamps: CatalogVerificationStamps = {
      consume: () => stamped && consume(),
      save: () => {
        stamped = true;
      },
      clear: () => {
        stamped = false;
        return true;
      },
    };
    let reportFailure!: (error: Error) => void;
    const failure = new Promise<Error>((resolve) => {
      reportFailure = resolve;
    });
    const onDeepFailure = vi.fn(reportFailure);
    const subject = cache(
      async (_i, _o, deep) => {
        calls.push(deep);
        return "ok";
      },
      { stamps, deepJob: { job: "sqlite-integrity" }, onDeepFailure },
    );
    const lease = await subject.acquire(input);
    const error = await failure;
    await new Promise((resolve) => setImmediate(resolve));
    expect(onDeepFailure).toHaveBeenCalledOnce();
    expect(error.message).toMatch(/integrity check failed|malformed|corrupt/iu);
    expect(consume).toHaveBeenCalled();
    expect(() => lease.assertHeld()).toThrow(/deep verification failed/u);
    lease.release();
    (await subject.acquire(input)).release();
    expect(calls).toEqual([false, true]);
  }, 40_000);

  it("fully verifies when a matching stamp cannot be cleaned up", async () => {
    const { path } = sqliteFixture(),
      input = identityOf(path),
      stamps = fileCatalogVerificationStamps(path);
    const first = cache(async () => "ok", { stamps });
    (await first.acquire(input)).release();
    first.close();
    const verify = vi.fn(async () => "ok");
    stampCleanupFailure.fail = true;
    try {
      const next = cache(verify, { stamps, deepJob: { job: "sqlite-integrity" } });
      (await next.acquire(input)).release();
      next.close();
    } finally {
      stampCleanupFailure.fail = false;
    }
    expect(verify.mock.calls[0][2]).toBe(true);
  });

  it("keeps the verified catalog usable when a failed save cannot clean up", async () => {
    const { path } = sqliteFixture(),
      input = identityOf(path),
      stamps = fileCatalogVerificationStamps(path);
    mkdirSync(`${path}.verified.json`);
    const verify = vi.fn(async () => "ok");
    stampCleanupFailure.fail = true;
    try {
      const next = cache(verify, { stamps, deepJob: { job: "sqlite-integrity" } });
      (await next.acquire(input)).release();
      next.close();
    } finally {
      stampCleanupFailure.fail = false;
    }
    expect(verify.mock.calls[0][2]).toBe(true);
  });

  it("removes its unique temporary file when atomic promotion fails", () => {
    const { directory, path } = sqliteFixture();
    mkdirSync(`${path}.verified.json`);
    fileCatalogVerificationStamps(path).save("key");
    expect(readdirSync(directory).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });

  it.skipIf(process.platform !== "win32")("reuses an entry for Windows path casing changes", async () => {
    const { path } = sqliteFixture(),
      input = identityOf(path),
      verify = vi.fn(async () => "ok");
    const subject = cache(verify, {});
    const first = await subject.acquire(input),
      second = await subject.acquire({ ...input, path: path.toUpperCase() });
    expect(verify).toHaveBeenCalledTimes(1);
    first.release();
    second.release();
  });

  it("clears the stamp when the background check fails", async () => {
    const { path } = sqliteFixture(true),
      input = identityOf(path),
      stamps = fileCatalogVerificationStamps(path);
    const warm = cache(async () => "ok", { stamps });
    (await warm.acquire(input)).release();
    warm.close();
    let report!: (error: Error) => void;
    const failure = new Promise<Error>((resolve) => {
      report = resolve;
    });
    const next = cache(async () => "ok", { stamps, deepJob: { job: "sqlite-integrity" }, onDeepFailure: report });
    const lease = await next.acquire(input);
    try {
      await failure;
      expect(existsSync(`${path}.verified.json`)).toBe(false);
      expect(() => lease.assertHeld()).toThrow(/deep verification failed/u);
    } finally {
      lease.release();
    }
    const verify = vi.fn(async () => "ok");
    (
      await cache(verify, { stamps, deepJob: { job: "sqlite-integrity" }, deferBackground: true }).acquire(input)
    ).release();
    expect(verify.mock.calls[0][2]).toBe(true);
  }, 40_000);

  it("does not modify another file through a linked stamp", () => {
    const { directory, path } = sqliteFixture(),
      target = join(directory, "unrelated");
    writeFileSync(target, "unrelated contents");
    linkSync(target, `${path}.verified.json`);
    expect(fileCatalogVerificationStamps(path).consume("key")).toBe(false);
    expect(readFileSync(target, "utf8")).toBe("unrelated contents");
  });

  it("does not republish a stamp when the completion callback fails", async () => {
    const { path } = sqliteFixture(),
      input = identityOf(path),
      stamps = fileCatalogVerificationStamps(path);
    const warm = cache(async () => "ok", { stamps });
    (await warm.acquire(input)).release();
    warm.close();
    let report!: (error: Error) => void;
    const failure = new Promise<Error>((resolve) => {
      report = resolve;
    });
    const next = cache(async () => "ok", {
      stamps,
      deepJob: { job: "sqlite-integrity" },
      onDeepComplete: () => {
        throw new Error("completion failed");
      },
      onDeepFailure: report,
    });
    const lease = await next.acquire(input);
    expect((await failure).message).toBe("completion failed");
    expect(existsSync(`${path}.verified.json`)).toBe(false);
    expect(() => lease.assertHeld()).toThrow(/deep verification failed/u);
    lease.release();
  }, 40_000);

  it("rechecks identical legacy bytes when the reconciliation receipt changes", async () => {
    const { path, receipt } = legacyReceipt();
    let saved = "";
    const stamps: CatalogVerificationStamps = {
      consume: (key) => {
        if (key !== saved) return false;
        saved = "";
        return true;
      },
      save: (key) => {
        saved = key;
      },
    };
    const first = createLegacyCatalogCache(receipt, { stamps, openGuard: fakeGuard });
    (await first.acquire(receipt.identity)).release();
    first.close();
    const changed = structuredClone(receipt);
    changed.rows[0].sha256 = "0".repeat(64);
    const second = createLegacyCatalogCache(changed, { stamps, openGuard: fakeGuard });
    try {
      await expect(second.acquire(changed.identity)).rejects.toThrow(/row\/history reconciliation/u);
    } finally {
      second.close();
    }
    expect(identityOf(path).sha256).toBe(receipt.identity.sha256);
  });

  it("binds the legacy stamp to the construction-time receipt snapshot", async () => {
    const { receipt } = legacyReceipt();
    const original = structuredClone(receipt);
    let saved = "",
      consumed = false;
    const stamps: CatalogVerificationStamps = {
      consume: (key) => {
        if (key !== saved) return false;
        consumed = true;
        saved = "";
        return true;
      },
      save: (key) => {
        saved = key;
      },
    };
    const first = createLegacyCatalogCache(receipt, { stamps, openGuard: fakeGuard });
    // Mutating the caller's object after construction must not change the snapshot being hashed or verified.
    receipt.rows[0].sha256 = "0".repeat(64);
    receipt.schemaSha256 = "0".repeat(64);
    receipt.originDatabaseSha256 = "mutated";
    (await first.acquire(original.identity)).release();
    first.close();
    expect(saved).not.toBe("");
    const second = createLegacyCatalogCache(original, { stamps, openGuard: fakeGuard });
    try {
      (await second.acquire(original.identity)).release();
    } finally {
      second.close();
    }
    expect(consumed).toBe(true);
  });
});
