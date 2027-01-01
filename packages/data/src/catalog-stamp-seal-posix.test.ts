import { afterEach, describe, expect, it, vi } from "vitest";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { openPosixGuard } from "./catalog-file-guard-posix.js";
import { posixSeal } from "./catalog-stamp-seal-posix.js";
import {
  catalogDeepVerifierVersion,
  fileCatalogVerificationStamps,
  GuardedCatalogFileCache,
  type CatalogVerificationIdentity,
} from "./catalog-verified-files.js";

const injectedStat = vi.hoisted(() => ({ current: undefined as unknown }));
vi.mock("node:fs", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:fs")>();
  const passthrough = original.lstatSync;
  return {
    ...original,
    lstatSync: ((path: string, options?: unknown) => {
      if (injectedStat.current !== undefined) return injectedStat.current;
      return (passthrough as (p: string, o?: unknown) => unknown)(path, options);
    }) as unknown as typeof original.lstatSync,
  };
});

const roots: string[] = [];
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "t3-seal-posix-"));
  roots.push(root);
  return root;
}
afterEach(() => {
  injectedStat.current = undefined;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("POSIX catalog stamp seal", () => {
  it("round trips sealed text and rejects tampering, truncation and another key", () => {
    const first = fixture();
    const second = fixture();
    const sealer = posixSeal(join(first, "stamp-seal.key"));
    const other = posixSeal(join(second, "stamp-seal.key"));
    const text = '{"key":"verified"}';
    const sealed = sealer.seal(text);
    expect(sealer.unseal(sealed)).toBe(text);
    const bytes = Buffer.from(sealed, "base64");
    bytes[bytes.length - 1] ^= 1;
    expect(() => sealer.unseal(bytes.toString("base64"))).toThrow();
    expect(() => sealer.unseal(sealed.slice(0, Math.floor(sealed.length / 2)))).toThrow();
    expect(() => other.unseal(sealed)).toThrow();
  });

  it("refuses a 10-byte key", () => {
    const root = fixture();
    const keyPath = join(root, "stamp-seal.key");
    writeFileSync(keyPath, randomBytes(10), { mode: 0o600 });
    expect(() => posixSeal(keyPath)).toThrow("Catalog stamp key is damaged or readable by others");
  });

  it("creates one key without leftover temp files for two sealers", () => {
    const root = fixture();
    const keyPath = join(root, "stamp-seal.key");
    const first = posixSeal(keyPath);
    const key = readFileSync(keyPath);
    const second = posixSeal(keyPath);
    expect(readFileSync(keyPath).equals(key)).toBe(true);
    expect(readdirSync(root)).toEqual(["stamp-seal.key"]);
    expect(second.unseal(first.seal("shared"))).toBe("shared");
  });

  it("refuses key modes and owners that expose the key", () => {
    const root = fixture();
    const keyPath = join(root, "stamp-seal.key");
    writeFileSync(keyPath, randomBytes(32), { mode: 0o600 });
    const fake = (mode: number, uid: number) => ({
      isFile: () => true,
      isSymbolicLink: () => false,
      size: 32,
      mode,
      uid,
    });
    injectedStat.current = fake(0o100644, 1234);
    expect(() => posixSeal(keyPath, 1234, "linux")).toThrow("Catalog stamp key is damaged or readable by others");
    injectedStat.current = fake(0o100600, 999);
    expect(() => posixSeal(keyPath, 1234, "linux")).toThrow("Catalog stamp key is damaged or readable by others");
    injectedStat.current = fake(0o100600, 1234);
    const sealer = posixSeal(keyPath, 1234, "linux");
    expect(sealer.unseal(sealer.seal("allowed"))).toBe("allowed");
  });

  it.skipIf(process.platform === "win32")("refuses a real key readable by others", () => {
    const root = fixture();
    const keyPath = join(root, "stamp-seal.key");
    mkdirSync(dirname(keyPath), { recursive: true });
    writeFileSync(keyPath, randomBytes(32), { mode: 0o644 });
    chmodSync(keyPath, 0o644);
    expect(() => posixSeal(keyPath)).toThrow("Catalog stamp key is damaged or readable by others");
  });

  it("runs a fresh check when a stamp was sealed with another key", async () => {
    const root = fixture();
    const componentPath = join(root, "catalog.sqlite");
    writeFileSync(componentPath, "catalog bytes");
    const bytes = readFileSync(componentPath);
    const identity: CatalogVerificationIdentity = {
      path: componentPath,
      format: "test-stamp",
      schemaVersion: 1,
      normalizationVersion: "test",
      runtimeVersion: process.version,
      sourceManifestSha256: "a".repeat(64),
      sha256: createHash("sha256").update(bytes).digest("hex"),
      sizeBytes: bytes.length,
    };
    const previousRoot = process.env.MTG_TOOL_DATA_ROOT;
    process.env.MTG_TOOL_DATA_ROOT = join(root, "data-root");
    try {
      const base = fileCatalogVerificationStamps(componentPath);
      let key = "";
      const stamps = {
        ...base,
        save(next: string) {
          key = next;
          base.save(next);
        },
      };
      const calls: boolean[] = [];
      const first = new GuardedCatalogFileCache(
        async (_identity, _open, deep) => {
          calls.push(deep);
          return "ok";
        },
        { stamps, deepJob: { job: "sqlite-integrity" }, openGuard: openPosixGuard },
      );
      (await first.acquire(identity)).release();
      first.close();
      expect(key).not.toBe("");
      const foreign = posixSeal(join(root, "other", "stamp-seal.key"));
      writeFileSync(
        `${componentPath}.verified.json`,
        foreign.seal(
          JSON.stringify({
            format: "mtg-tool-catalog-verified-stamp-v3",
            verifier: catalogDeepVerifierVersion,
            key,
          }),
        ),
      );
      const next = new GuardedCatalogFileCache(
        async (_identity, _open, deep) => {
          calls.push(deep);
          return "ok";
        },
        { stamps: base, deepJob: { job: "sqlite-integrity" }, openGuard: openPosixGuard },
      );
      (await next.acquire(identity)).release();
      next.close();
      expect(calls).toEqual([true, true]);
    } finally {
      if (previousRoot === undefined) delete process.env.MTG_TOOL_DATA_ROOT;
      else process.env.MTG_TOOL_DATA_ROOT = previousRoot;
    }
  });
});
