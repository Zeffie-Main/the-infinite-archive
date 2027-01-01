import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  createReadStream,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { lstat } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { sealCatalogStamp, unsealCatalogStamp } from "./catalog-stamp-seal.js";
import { openDatabase, type DatabaseConnection } from "./database.js";
import { openCatalogFileGuard, type CatalogFileGuard } from "./catalog-file-guard.js";
import { startCatalogDeepVerification, type CatalogDeepJob, type CatalogDeepRun } from "./catalog-deep-verify.js";

/** Format, source and expected byte identity. */
export interface CatalogVerificationIdentity {
  path: string;
  format: string;
  schemaVersion: number;
  normalizationVersion: string;
  runtimeVersion: string;
  sourceManifestSha256: string;
  sha256: string;
  sizeBytes: number;
}
export interface VerifiedCatalogFileLease<T> {
  readonly identity: Readonly<CatalogVerificationIdentity>;
  readonly nativeIdentity: string;
  readonly evidence: T;
  assertHeld(): void;
  release(): void;
}
interface Entry<T> {
  identity: Readonly<CatalogVerificationIdentity>;
  key: string;
  proof: string;
  guard: CatalogFileGuard;
  ready: Promise<T>;
  /** `ready` resolved, so the cheap checks (and, unless `stamped`, the deep ones) passed. */
  resolved?: boolean;
  references: number;
  retired: boolean;
  /** Startup used a stamp and still needs its first successful background deep check. */
  stamped: boolean;
  deep?: CatalogDeepRun;
  completion?: Promise<void>;
  timer?: ReturnType<typeof setTimeout>;
  /** Set by shutdown cancellation so a terminated check neither poisons nor republishes. */
  stopRequested?: boolean;
  /** Set when the background deep checks failed: every lease on this entry stops being valid. */
  poison?: Error;
}
const issuedLeases = new WeakSet<object>();
export function assertVerifiedCatalogLease<T>(lease: VerifiedCatalogFileLease<T>): void {
  assert(issuedLeases.has(lease), "Catalog lease was not issued by the guarded verifier");
  lease.assertHeld();
}
const hashPattern = /^[a-f0-9]{64}$/u;
const pathKey = (path: string) => resolve(path).toLowerCase();
function validateIdentity(identity: CatalogVerificationIdentity): void {
  assert(identity.path === resolve(identity.path), "Catalog path must be absolute and canonical");
  assert(
    identity.format && identity.normalizationVersion && identity.runtimeVersion,
    "Missing catalog compatibility identity",
  );
  assert(Number.isSafeInteger(identity.schemaVersion) && identity.schemaVersion > 0, "Invalid catalog schema version");
  assert(Number.isSafeInteger(identity.sizeBytes) && identity.sizeBytes > 0, "Invalid catalog size");
  assert(
    hashPattern.test(identity.sha256) && hashPattern.test(identity.sourceManifestSha256),
    "Invalid catalog proof hash",
  );
}
function proofKey(identity: CatalogVerificationIdentity, context: string | undefined): string {
  return JSON.stringify([
    pathKey(identity.path),
    identity.format,
    identity.schemaVersion,
    identity.normalizationVersion,
    identity.runtimeVersion,
    identity.sourceManifestSha256,
    identity.sha256,
    identity.sizeBytes,
    context,
  ]);
}
/**
 * Records a full verification for a proof and guarded file identity. The background check rehashes the bytes.
 */
export interface CatalogVerificationStamps {
  /** Return true for a matching stamp; the cache re-saves it until a deep check fails. */
  consume(key: string): boolean;
  save(key: string): void;
  clear?(): boolean;
}
/** Bump when the deep checks change so older stamps stop vouching for them. */
export const catalogDeepVerifierVersion = 1;
const stampFormat = "mtg-tool-catalog-verified-stamp-v3";
export const catalogStampTempSafeAgeMs = 60 * 60 * 1000;
// A live writer holds a temp for milliseconds, so a day-old pid-named temp is stale even if the pid was reused.
export const catalogStampTempMaxAgeMs = 24 * 60 * 60 * 1000;
export function cleanupCatalogStampTemps(componentPath: string): boolean {
  const stampName = `${basename(componentPath)}.verified.json`;
  const uuid = "[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}";
  const pattern = new RegExp(`^(?:(${uuid})|(\\d+)\\.(${uuid}))\\.tmp$`, "u");
  let success = true;
  try {
    for (const name of readdirSync(dirname(componentPath))) {
      if (!name.startsWith(`${stampName}.`)) continue;
      const match = pattern.exec(name.slice(stampName.length + 1));
      if (!match) continue;
      const path = join(dirname(componentPath), name);
      try {
        const info = lstatSync(path);
        if (
          !info.isFile() ||
          info.isSymbolicLink() ||
          info.nlink !== 1 ||
          Date.now() - info.mtimeMs < catalogStampTempSafeAgeMs
        )
          continue;
        if (match[2] && Date.now() - info.mtimeMs >= catalogStampTempMaxAgeMs) {
          console.warn("Removing catalog stamp temp older than the hard age limit", path);
        } else if (match[2]) {
          const pid = Number(match[2]);
          if (!Number.isSafeInteger(pid) || pid <= 0) continue;
          try {
            process.kill(pid, 0);
            continue;
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ESRCH") continue;
          }
        }
        // shortcut: legacy UUID files have no owner; sweep only at single-writer startup before verification.
        rmSync(path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue; // already gone is success
        success = false;
        console.warn("Catalog stamp temp cleanup failed", path, error);
      }
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return true; // no components directory yet: nothing to sweep
    success = false;
    console.warn("Catalog stamp temp cleanup failed", dirname(componentPath), error);
  }
  return success;
}
export function fileCatalogVerificationStamps(componentPath: string, allowConsume = true): CatalogVerificationStamps {
  const path = `${componentPath}.verified.json`;
  return {
    clear() {
      // A failed startup sweep disables stamp reuse; leave the marker untouched for a later clean startup.
      if (!allowConsume) return true;
      try {
        const info = lstatSync(path);
        if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1) return true;
        rmSync(path);
        return true;
      } catch (error) {
        return (error as NodeJS.ErrnoException).code === "ENOENT";
      }
    },
    consume(key) {
      if (!allowConsume) return false;
      const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
      try {
        const info = lstatSync(path);
        if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1) return false;
        renameSync(path, temporary);
      } catch {
        return false;
      }
      let matched = false;
      try {
        const info = lstatSync(temporary);
        if (info.isFile() && !info.isSymbolicLink() && info.nlink === 1 && info.size <= 64 * 1024) {
          const stamp = JSON.parse(unsealCatalogStamp(readFileSync(temporary, "utf8"))) as Record<string, unknown>;
          matched = stamp.format === stampFormat && stamp.verifier === catalogDeepVerifierVersion && stamp.key === key;
        }
      } catch {
        matched = false;
      } finally {
        try {
          rmSync(temporary, { force: true });
        } catch {
          // A stamp that cannot be retired must not authorize a skipped deep check.
          matched = false;
        }
      }
      return matched;
    },
    save(key) {
      if (!allowConsume) return;
      const contents = JSON.stringify({ format: stampFormat, verifier: catalogDeepVerifierVersion, key });
      if (Buffer.byteLength(contents) > 16 * 1024) return;
      const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
      let created = false;
      try {
        const fd = openSync(temporary, "wx");
        created = true;
        try {
          writeFileSync(fd, sealCatalogStamp(contents));
        } finally {
          closeSync(fd);
        }
        renameSync(temporary, path);
      } catch {
        // A cleanup failure must not void an already-verified catalog; it only leaks a temporary file.
        if (created) {
          try {
            rmSync(temporary, { force: true });
          } catch {
            // The caller already passed full verification; the orphan is a cleanup concern only.
          }
        }
      }
    },
  };
}
/** Activation/replacement verification always deep-checks, then publishes the sealed marker. */
export function fullCatalogVerificationStamps(componentPath: string): CatalogVerificationStamps {
  const stamps = fileCatalogVerificationStamps(componentPath);
  return { ...stamps, consume: () => false };
}
export interface GuardedCatalogFileCacheOptions {
  stamps?: CatalogVerificationStamps;
  /** Bind the saved proof to every additional input consumed by the deep verifier. */
  proofContext?: string;
  /** Re-runs the skipped deep checks in a worker once a stamped proof is issued. */
  deepJob?: CatalogDeepJob;
  onDeepFailure?: (error: Error) => void;
  onDeepComplete?: () => void;
  deferBackground?: boolean;
  onStampResult?: (matched: boolean | undefined) => void;
  /** Tests substitute the Windows-only native guard. */
  openGuard?: (path: string) => CatalogFileGuard;
}
async function assertClosedCatalog(identity: CatalogVerificationIdentity): Promise<void> {
  for (const suffix of ["-wal", "-shm", "-journal"]) {
    await lstat(identity.path + suffix).then(
      () => {
        throw new Error("Catalog verification requires a closed, sidecar-free component");
      },
      (error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
      },
    );
  }
  const info = await lstat(identity.path);
  assert(info.isFile() && info.nlink === 1 && !info.isSymbolicLink(), "Catalog is not a plain single-link file");
  assert.equal(info.size, identity.sizeBytes, "Catalog size mismatch");
}
async function closedBytes(identity: CatalogVerificationIdentity): Promise<void> {
  await assertClosedCatalog(identity);
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(identity.path)) hash.update(chunk);
  assert.equal(hash.digest("hex"), identity.sha256, "Catalog hash mismatch");
}

/**
 * Lifetime mechanism only: the supplied format verifier must establish exact schema,
 * source manifests, integrity/FKs, facts, identities and retained-history closure.
 * Full verification completes once under the native guard; new reference lookups
 * remain the responsibility of the production dependency resolver.
 */
export class GuardedCatalogFileCache<T> {
  readonly #entries = new Map<string, Entry<T>>();
  readonly #verify: (
    identity: Readonly<CatalogVerificationIdentity>,
    open: () => DatabaseConnection,
    deep: boolean,
  ) => Promise<T>;
  readonly #options: GuardedCatalogFileCacheOptions;
  #closed = false;
  #backgroundEnabled: boolean;
  /** `deep` is false only when a stamp already vouched for these bytes; the verifier then skips its deep checks. */
  constructor(
    verify: (
      identity: Readonly<CatalogVerificationIdentity>,
      open: () => DatabaseConnection,
      deep: boolean,
    ) => Promise<T>,
    options: GuardedCatalogFileCacheOptions = {},
  ) {
    this.#verify = verify;
    this.#options = options;
    this.#backgroundEnabled = !options.deferBackground;
  }

  async acquire(input: CatalogVerificationIdentity): Promise<VerifiedCatalogFileLease<T>> {
    assert(!this.#closed, "Catalog verification cache is closed");
    const identity = Object.freeze({ ...input });
    validateIdentity(identity);
    const path = pathKey(identity.path),
      proof = proofKey(identity, this.#options.proofContext);
    let entry = this.#entries.get(path);
    if (entry)
      assert.equal(entry.proof, proof, "Catalog compatibility identity changed; invalidate and fully reverify");
    else {
      const guard = (this.#options.openGuard ?? openCatalogFileGuard)(identity.path);
      const stamps = this.#options.stamps;
      let stamped: boolean;
      let key: string;
      try {
        guard.assertHeld();
        const info = lstatSync(identity.path);
        assert(info.isFile() && !info.isSymbolicLink() && info.nlink === 1, "Catalog is not a plain single-link file");
        key = JSON.stringify([proof, guard.identity, info.size, info.mtimeMs]);
        stamped = this.#options.deepJob ? (stamps?.consume(key) ?? false) : false;
        try {
          this.#options.onStampResult?.(this.#options.deepJob ? stamped : undefined);
        } catch {
          /* Diagnostic only. */
        }
        if (!stamped && stamps?.clear && !stamps.clear()) throw new Error("Cannot retire catalog verification stamp");
      } catch (error) {
        guard.close();
        throw error;
      }
      const created: Entry<T> = {
        identity,
        key,
        proof,
        guard,
        references: 0,
        retired: false,
        stamped,
        ready: Promise.resolve(undefined as T),
      };
      entry = created;
      this.#entries.set(path, created);
      created.ready = (async () => {
        guard.assertHeld();
        if (stamped) await assertClosedCatalog(identity);
        else await closedBytes(identity);
        const evidence = await this.#verify(
          identity,
          () =>
            openImmutableCatalog({
              identity,
              nativeIdentity: guard.identity,
              evidence: undefined,
              assertHeld: () => guard.assertHeld(),
              release: () => {
                throw new Error("Verifier does not own the native guard");
              },
            }),
          !stamped,
        );
        guard.assertHeld();
        stamps?.save(key); // consume() retired a matching stamp; keep it until a deep check fails or the file changes
        if (!stamped) this.#schedule(created, 5_000);
        created.resolved = true;
        return evidence;
      })().catch((error) => {
        if (this.#entries.get(path) === created) this.#entries.delete(path);
        created.retired = true;
        guard.close();
        throw error;
      });
    }
    if (this.#backgroundEnabled && !entry.deep && entry.stamped && this.#options.deepJob)
      void entry.ready
        .then(() => (this.#backgroundEnabled ? this.#startDeep(entry) : undefined))
        .catch((error: unknown) => this.#deepFailed(entry, error));
    // Count before awaiting: close/invalidate must retain the guard during verification.
    entry.references++;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      entry.references--;
      if (entry.retired && entry.references === 0) entry.guard.close();
    };
    try {
      const evidence = await entry.ready;
      assert(!this.#closed && !entry.retired, "Catalog verification was retired during acquisition");
      entry.guard.assertHeld();
      const lease = Object.freeze({
        identity: entry.identity,
        nativeIdentity: entry.guard.identity,
        evidence,
        assertHeld: () => {
          assert(!released, "Catalog proof lease is released");
          if (entry.poison) throw new Error("Catalog deep verification failed after startup", { cause: entry.poison });
          entry.guard.assertHeld();
        },
        release,
      });
      issuedLeases.add(lease);
      return lease;
    } catch (error) {
      // A failed native identity check cannot leave reusable authority behind.
      if (this.#entries.get(path) === entry) this.#entries.delete(path);
      entry.retired = true;
      release();
      throw error;
    }
  }

  #schedule(entry: Entry<T>, delayMs = 24 * 60 * 60 * 1000): void {
    if (!this.#backgroundEnabled || !this.#options.deepJob || !this.#options.stamps || entry.retired || this.#closed)
      return;
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = setTimeout(() => {
      void this.#startDeep(entry).catch(() => {});
    }, delayMs);
    entry.timer.unref();
  }

  /** Holds the guard until the serialized background check has finished. */
  #startDeep(entry: Entry<T>): Promise<void> {
    if (entry.completion)
      return entry.stopRequested ? entry.completion.then(() => this.#startDeep(entry)) : entry.completion;
    if (entry.retired || this.#closed || !this.#options.deepJob)
      return Promise.reject(new Error("Catalog verification unavailable"));
    if (entry.timer) clearTimeout(entry.timer);
    entry.stopRequested = false;
    const run = startCatalogDeepVerification(entry.identity.path, this.#options.deepJob, entry.identity.sha256);
    entry.deep = run;
    entry.references++;
    const completion = run.done
      .then(() => {
        if (!entry.retired && !this.#closed && !entry.stopRequested) {
          entry.guard.assertHeld();
          this.#options.onDeepComplete?.();
          this.#options.stamps?.save(entry.key);
          entry.stamped = false;
        }
      })
      .catch((error: unknown) => {
        if (entry.stopRequested) return;
        this.#deepFailed(entry, error);
        throw error;
      })
      .finally(() => {
        entry.deep = undefined;
        entry.completion = undefined;
        entry.references--;
        if (entry.retired && entry.references === 0) entry.guard.close();
        else this.#schedule(entry);
      });
    entry.completion = completion;
    return completion;
  }
  startBackground(): void {
    if (this.#closed || this.#backgroundEnabled) return;
    this.#backgroundEnabled = true;
    for (const entry of this.#entries.values()) {
      if (entry.stamped)
        void entry.ready
          .then(() => (this.#backgroundEnabled ? this.#startDeep(entry) : undefined))
          .catch((error: unknown) => this.#deepFailed(entry, error));
      else this.#schedule(entry, 5_000);
    }
  }
  /** Shutdown cancels background work but keeps the verified entries reusable by their owner. */
  stopBackground(): void {
    this.#backgroundEnabled = false;
    for (const entry of this.#entries.values()) {
      if (entry.timer) {
        clearTimeout(entry.timer);
        entry.timer = undefined;
      }
      if (entry.deep) {
        entry.stopRequested = true;
        entry.deep.terminate();
      }
    }
  }
  verificationRunning(): boolean {
    return [...this.#entries.values()].some((entry) => !!entry.completion);
  }
  /** Keys (proof, file identity, size, time) whose full check completed here and whose guard still holds. */
  verifiedKeys(): string[] {
    return [...this.#entries.values()].flatMap((entry) => {
      // A stamp alone is not a check made by this process.
      if (!entry.resolved || entry.stamped || entry.retired || entry.poison) return [];
      try {
        entry.guard.assertHeld();
      } catch {
        return [];
      }
      return [entry.key];
    });
  }
  async verifyNow(): Promise<void> {
    assert(!this.#closed, "Catalog verification cache is closed");
    await Promise.all([...this.#entries.values()].map((entry) => this.#startDeep(entry)));
  }
  /** A failed or unstartable deep check must never leave a serving, stamped proof behind. */
  #deepFailed(entry: Entry<T>, error: unknown): void {
    if (entry.retired) return;
    entry.poison = error instanceof Error ? error : new Error(String(error));
    // The stamp survives startup and shutdown, so only a failed check retires it: a fresh acquire must fully verify.
    if (this.#options.stamps?.clear && !this.#options.stamps.clear())
      entry.poison = new Error("Cannot retire catalog verification stamp", { cause: entry.poison });
    for (const [path, candidate] of this.#entries) if (candidate === entry) this.#entries.delete(path);
    entry.retired = true;
    if (entry.references === 0) entry.guard.close();
    this.#options.onDeepFailure?.(entry.poison);
  }
  #retire(entry: Entry<T>): void {
    entry.retired = true;
    if (entry.timer) clearTimeout(entry.timer);
    entry.deep?.terminate();
    if (entry.references === 0) entry.guard.close();
  }
  invalidate(path: string): void {
    const key = pathKey(path),
      entry = this.#entries.get(key);
    if (!entry) return;
    this.#entries.delete(key);
    this.#retire(entry);
  }
  close(): void {
    this.#closed = true;
    for (const entry of this.#entries.values()) this.#retire(entry);
    this.#entries.clear();
  }
}

/** URI mode must be enabled before the pinned native SQLite binding first loads. */
export function immutableCatalogUri(path: string): string {
  const uri = pathToFileURL(path);
  uri.search = "mode=ro&immutable=1";
  return uri.href;
}

/** A byte guard does not authorize reading an unverified WAL/journal sidecar. */
export function openImmutableCatalog<T>(lease: VerifiedCatalogFileLease<T>): DatabaseConnection {
  lease.assertHeld();
  let connection: DatabaseConnection;
  try {
    connection = openDatabase(immutableCatalogUri(lease.identity.path), { readonly: true, fileMustExist: true });
  } catch (error) {
    throw new Error(
      "Immutable catalog URI open failed; production requires SQLITE_USE_URI=1 before native SQLite initialization",
      { cause: error },
    );
  }
  try {
    const file = (connection.sqlite.pragma("database_list") as { name: string; file: string }[]).find(
      (row) => row.name === "main",
    )?.file;
    assert(
      file && pathKey(file) === pathKey(lease.identity.path),
      "Native runtime did not interpret the immutable catalog URI",
    );
    lease.assertHeld();
    return connection;
  } catch (error) {
    connection.close();
    throw error;
  }
}
