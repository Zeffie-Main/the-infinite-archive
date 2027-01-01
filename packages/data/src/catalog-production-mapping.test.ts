import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { certifyProductionComponentPair, verifyProductionComponentPairs } from "./catalog-production-mapping.js";
import { GuardedCatalogFileCache, type VerifiedCatalogFileLease } from "./catalog-verified-files.js";

process.env.SQLITE_USE_URI = "1";

const sha = () => `${randomUUID().replaceAll("-", "")}${randomUUID().replaceAll("-", "")}`;

describe("production component pair certification", () => {
  it("reports a second certification of the same pair as cached", () => {
    const left = { generationId: "left", sha256: sha() };
    const right = { generationId: "right", sha256: sha() };
    let checks = 0;
    expect(certifyProductionComponentPair(left, right, () => checks++)).toBe(false);
    expect(checks).toBe(1);
    expect(certifyProductionComponentPair(left, right, () => checks++)).toBe(true);
    expect(checks).toBe(1);
  });

  it("misses when either file has a different sha256", () => {
    const left = { generationId: "left", sha256: sha() };
    const right = { generationId: "right", sha256: sha() };
    const changed = { ...right, sha256: sha() };
    let checks = 0;
    certifyProductionComponentPair(left, right, () => checks++);
    expect(certifyProductionComponentPair(left, changed, () => checks++)).toBe(false);
    expect(checks).toBe(2);
  });

  it("rethrows a conflicting pair on every call and never certifies it", () => {
    const left = { generationId: "left", sha256: sha() };
    const right = { generationId: "right", sha256: sha() };
    let checks = 0;
    const conflict = () => {
      checks++;
      throw new Error("Conflicting production printing/Oracle identity");
    };
    expect(() => certifyProductionComponentPair(left, right, conflict)).toThrow(/Conflicting production/);
    expect(() => certifyProductionComponentPair(left, right, conflict)).toThrow(/Conflicting production/);
    expect(checks).toBe(2);
  });
});

it.each([
  { oracle: "shared", provider: "provider", conflict: null },
  { oracle: "different", provider: "provider", conflict: /Conflicting production printing\/Oracle identity/u },
  { oracle: "shared", provider: "different", conflict: /Conflicting production source provenance/u },
])(
  "certifies the whole parallel closure only when every pair agrees ($conflict)",
  async ({ oracle, provider, conflict }) => {
    const directory = mkdtempSync(join(tmpdir(), "ia-catalog-pairs-"));
    const leases: VerifiedCatalogFileLease<object>[] = [];
    const cache = new GuardedCatalogFileCache(() => ({}), {
      openGuard: () => ({ identity: "test-guard", assertHeld() {}, close() {} }),
    });
    try {
      for (const [index, value] of [null, null, "shared", oracle].entries()) {
        const path = join(directory, `component-${index}.sqlite`);
        const db = new Database(path);
        try {
          db.exec(`
          CREATE TABLE printings(printing_id TEXT PRIMARY KEY NOT NULL, oracle_id TEXT);
          CREATE TABLE source_snapshots(id TEXT PRIMARY KEY NOT NULL, provider TEXT, feed TEXT,
            provider_updated_at TEXT, provider_updated_state TEXT, provider_updated_reason TEXT,
            retrieved_at TEXT, content_sha256 TEXT, source_schema TEXT)
        `);
          const insert = db.prepare("INSERT INTO printings VALUES (?, ?)");
          insert.run("shared-printing", value);
          insert.run(randomUUID(), "unique");
          if (index >= 2)
            db.prepare("INSERT INTO source_snapshots(id,provider) VALUES('source',?)").run(
              index === 2 ? "provider" : provider,
            );
        } finally {
          db.close();
        }
        const bytes = readFileSync(path);
        leases.push(
          await cache.acquire({
            path,
            format: "pair-test",
            schemaVersion: 1,
            normalizationVersion: "test",
            runtimeVersion: process.version,
            sourceManifestSha256: "a".repeat(64),
            sha256: createHash("sha256").update(bytes).digest("hex"),
            sizeBytes: bytes.length,
          }),
        );
      }
      const verification = verifyProductionComponentPairs(leases);
      if (conflict) await expect(verification).rejects.toThrow(conflict);
      else await expect(verification).resolves.toBeUndefined();
      const identities = leases.map((lease, index) => ({ generationId: String(index), sha256: lease.identity.sha256 }));
      // On any worker failure even a passing pair stays uncertified.
      expect(certifyProductionComponentPair(identities[0]!, identities[1]!, () => {})).toBe(!conflict);
    } finally {
      for (const lease of leases) lease.release();
      cache.close();
      rmSync(directory, { recursive: true, force: true });
    }
  },
);
