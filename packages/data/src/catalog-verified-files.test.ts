import { afterEach, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { GuardedCatalogFileCache, type CatalogVerificationIdentity } from "./catalog-verified-files.js";

const root = fileURLToPath(new URL("../../../.local/native-proof-tests/", import.meta.url));
mkdirSync(root, { recursive: true });
const cleanup: (() => void)[] = [];
function fixture(): CatalogVerificationIdentity {
  const directory = mkdtempSync(join(root, "fixture-")), path = join(directory, "catalog.cards");
  writeFileSync(path, "closed catalog"); cleanup.unshift(() => rmSync(directory, { recursive: true, force: true }));
  return { path, format: "test-lifetime-only", schemaVersion: 1, normalizationVersion: "test", runtimeVersion: process.version,
    sourceManifestSha256: "a".repeat(64), sha256: createHash("sha256").update(readFileSync(path)).digest("hex"), sizeBytes: readFileSync(path).length };
}
function cache<T>(verify: ConstructorParameters<typeof GuardedCatalogFileCache<T>>[0]) {
  const result = new GuardedCatalogFileCache(verify); cleanup.unshift(() => result.close()); return result;
}
afterEach(() => { for (const dispose of cleanup.splice(0)) dispose(); });
describe.skipIf(process.platform !== "win32" || process.arch !== "x64")("guarded proof lifetime", () => {
  it("coalesces cold verification and reuses proof without rereading whole bytes", async () => {
    const input = fixture(); let count = 0;
    const proofs = cache(async () => { count++; await new Promise(resolve => setImmediate(resolve)); return { verified: true }; });
    const [first, second] = await Promise.all([proofs.acquire(input), proofs.acquire(input)]);
    expect(count).toBe(1); expect(first.nativeIdentity).toBe(second.nativeIdentity);
    first.release(); first.release(); expect(() => first.assertHeld()).toThrow(/released/u);
    second.assertHeld(); second.release();
    const third = await proofs.acquire(input); expect(count).toBe(1);
    expect(() => writeFileSync(input.path, "cannot mutate idle proof")).toThrow(); third.release();
    proofs.close(); writeFileSync(input.path, "released");
  });
  it("binds every compatibility/source/hash field and rejects mismatched reuse", async () => {
    const input = fixture(), proofs = cache(async () => "evidence"), lease = await proofs.acquire(input);
    for (const change of [{ format: "new-format" }, { schemaVersion: 2 }, { normalizationVersion: "new" },
      { runtimeVersion: "new" }, { sourceManifestSha256: "b".repeat(64) }, { sha256: "c".repeat(64) }, { sizeBytes: input.sizeBytes + 1 }])
      await expect(proofs.acquire({ ...input, ...change })).rejects.toThrow(/identity changed/u);
    lease.release();
  });
  it("retirement keeps existing leases protected and requires fresh full verification", async () => {
    const input = fixture(); let count = 0;
    const proofs = cache(async () => ++count), first = await proofs.acquire(input);
    proofs.invalidate(input.path); first.assertHeld(); expect(() => writeFileSync(input.path, "bad")).toThrow();
    const second = await proofs.acquire(input); expect(count).toBe(2);
    first.release(); proofs.close(); second.assertHeld();
    await expect(proofs.acquire(input)).rejects.toThrow(/closed/u);
    expect(() => writeFileSync(input.path, "bad")).toThrow();
    second.release(); writeFileSync(input.path, "allowed");
  });
  it("refuses close/invalidation during cold verification and cleans pending handles", async () => {
    const input = fixture(); let finish!: () => void, entered!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const proofs = cache(async () => { entered(); await new Promise<void>(resolve => { finish = resolve; }); return "proof"; });
    const pending = proofs.acquire(input); await started;
    proofs.close(); expect(() => writeFileSync(input.path, "bad")).toThrow();
    finish(); await expect(pending).rejects.toThrow(/retired/u);
    writeFileSync(input.path, "released");
  });
  it("evicts failed full verification, releases protection, and permits a corrected retry", async () => {
    const input = fixture(); let count = 0;
    const proofs = cache(async () => { if (++count === 1) throw new Error("invalid source/fact closure"); return "valid"; });
    await expect(proofs.acquire(input)).rejects.toThrow(/invalid source/u);
    writeFileSync(input.path, "closed catalog");
    const lease = await proofs.acquire(input); expect(count).toBe(2); lease.release();
  });
  it("rejects malformed identities, hash/size mismatch and unclosed sidecars before the format verifier", async () => {
    const input = fixture(); let count = 0; const proofs = cache(async () => ++count);
    for (const change of [{ sha256: "bad" }, { schemaVersion: 0 }, { sizeBytes: -1 }, { runtimeVersion: "" },
      { sha256: "b".repeat(64) }, { sizeBytes: input.sizeBytes + 1 }])
      await expect(proofs.acquire({ ...input, ...change })).rejects.toThrow();
    writeFileSync(input.path + "-wal", "unverified");
    await expect(proofs.acquire(input)).rejects.toThrow(/sidecar/u);
    expect(count).toBe(0); rmSync(input.path + "-wal");
    (await proofs.acquire(input)).release(); expect(count).toBe(1);
  });
  it("opens pinned SQLite catalogs immutably and ignores newly injected WAL bytes", () => {
    const script = fileURLToPath(new URL("../scripts/catalog-file-lifetime-rehearsal.ts", import.meta.url));
    const run = spawnSync(process.execPath, ["--import", "tsx", script], { cwd: fileURLToPath(new URL("..", import.meta.url)),
      env: { ...process.env, SQLITE_USE_URI: "1" }, windowsHide: true, encoding: "utf8", timeout: 30_000 });
    expect(run.status, run.stdout + run.stderr).toBe(0);
    expect(JSON.parse(run.stdout)).toMatchObject({ immutableWalIsolation: true, immutableAttachmentIsolation: true, coldVerifications: 1, warmAcquisitions: 2 });
  });
  it("refuses a native runtime initialized without immutable URI support", () => {
    const script = fileURLToPath(new URL("../scripts/catalog-file-lifetime-rehearsal.ts", import.meta.url));
    const run = spawnSync(process.execPath, ["--import", "tsx", script, "--expect-disabled-uri"], {
      cwd: fileURLToPath(new URL("..", import.meta.url)), env: { ...process.env, SQLITE_USE_URI: "0" },
      windowsHide: true, encoding: "utf8", timeout: 30_000,
    });
    expect(run.status, run.stdout + run.stderr).toBe(0);
    expect(JSON.parse(run.stdout)).toMatchObject({ disabledUriRefused: true });
  });
});
