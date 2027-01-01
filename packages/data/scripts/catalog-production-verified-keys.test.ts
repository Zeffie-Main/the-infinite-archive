import { appendFileSync, chmodSync, copyFileSync, readFileSync, renameSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { gzipSync } from "node:zlib";
import Database from "better-sqlite3";
import { describe, expect, it, vi } from "vitest";
import { sha256File } from "../src/backup.js";
import { openProductionCompositionReadStore } from "../src/catalog-production-composition-read-store.js";
import { captureRegisteredProductionClosure } from "./catalog-production-composition-backup.js";
import {
  createProductionCatalogMaintenanceStore,
  type ProductionRefreshConfiguration,
  refreshProductionComposition,
  runProductionMaintenanceWorker,
} from "./catalog-production-maintenance.js";
import {
  createCommanderProfileSetupFixture,
  removeCommanderProfileSetupFixture,
} from "./commander-profile-setup-fixture.js";

const hashed = vi.hoisted(() => [] as string[]);
vi.mock("node:fs", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:fs")>();
  return {
    ...original,
    createReadStream: (...args: Parameters<typeof original.createReadStream>) => {
      hashed.push(String(args[0]));
      return original.createReadStream(...args);
    },
  };
});

// Once `record` is set, maintenance workers are only recorded; the refresh entry module then runs in this
// thread, where hashing is visible. Fixture setup and deep verification workers stay real.
const thread = vi.hoisted(() => ({
  workerData: null as unknown,
  parentPort: null as unknown,
  record: false,
  started: [] as Record<string, unknown>[],
}));
vi.mock("node:worker_threads", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:worker_threads")>();
  const { EventEmitter } = await import("node:events");
  return {
    ...original,
    get isMainThread() {
      return thread.workerData ? false : original.isMainThread; // the worker entry refuses the main thread
    },
    get workerData() {
      return thread.workerData;
    },
    get parentPort() {
      return thread.parentPort;
    },
    Worker: function (source: unknown, options: { workerData?: { entry?: string } }) {
      if (!thread.record || !options.workerData?.entry?.includes("catalog-production-maintenance-worker"))
        return new original.Worker(source as string, options as never);
      thread.started.push(options.workerData as Record<string, unknown>);
      const fake = Object.assign(new EventEmitter(), { postMessage() {} });
      setImmediate(() => fake.emit("exit", 1));
      return fake;
    },
  };
});

/** Which registered component files were hashed in full, by component directory name. */
function hashedComponents() {
  const names = hashed
    .filter((path) => path.endsWith(".sqlite") && path.includes(`${sep}components${sep}`))
    .map((path) => (path.endsWith("legacy-catalog.sqlite") ? "legacy" : dirname(path).split(sep).at(-1)!));
  hashed.length = 0;
  return names.sort();
}

describe.skipIf(process.platform !== "win32" || process.arch !== "x64")("refresh reuses this run's checks", () => {
  it("skips the repeated deep check only for a component whose key matches", async () => {
    const root = await mkdtemp(join(tmpdir(), "p1842-keys-"));
    try {
      const { handle } = await createCommanderProfileSetupFixture(root);
      const rows = await readFile(new URL("../../../data/fixtures/scryfall-bulk/all-cards.jsonl", import.meta.url));
      const compressed = gzipSync(rows);
      const archive = join(root, "candidate.gz");
      await writeFile(archive, compressed, { flag: "wx" });
      const sha256 = await sha256File(archive);
      const configuration = (generationId: string): ProductionRefreshConfiguration => ({
        candidate: {
          kind: "authored-offline-archive",
          directory: join(dirname(handle.userPath), "components", generationId),
          generationId,
          compressedFilePath: archive,
          compressedSha256: sha256,
          minimumRecords: 1,
          retrievedAt: "2026-10-01T00:00:00.000Z",
          bulkItem: {
            id: "40000000-0000-4000-8000-000000000001",
            type: "all_cards",
            name: "Authored verified keys",
            updated_at: "2026-10-01T00:00:00.000Z",
            compressed_size: compressed.length,
            jsonl_download_uri: "https://data.scryfall.io/never-requested-keys.gz",
          },
        },
      });
      await refreshProductionComposition(handle, configuration("first"), {});
      const candidate = join(dirname(handle.userPath), "components", "first", "catalog.sqlite");

      const user = new Database(handle.userPath, { fileMustExist: true });
      let reader = await openProductionCompositionReadStore(handle);
      try {
        const capture = async (keys?: readonly string[]) => {
          hashed.length = 0;
          const captured = await captureRegisteredProductionClosure(
            user,
            handle.userPath,
            handle,
            () => null,
            keys && new Set(keys),
          );
          captured.closure.close();
          return hashedComponents();
        };
        await reader.verifyNow!();
        const keys = reader.verifiedCatalogKeys!();
        expect(keys).toHaveLength(2);
        expect(await capture()).toEqual(["first", "legacy"]);
        expect(await capture(keys)).toEqual([]);

        thread.record = true;
        // The store passes its reader's keys to a refresh worker, and the worker entry hands them to the closure.
        const store = createProductionCatalogMaintenanceStore(handle, configuration("second"), undefined, () => reader);
        try {
          await expect(store.refresh({})).rejects.toThrow("Production worker stopped");
        } finally {
          store.close();
        }
        const workerData = thread.started.at(-1)!;
        expect(workerData.verifiedCatalogKeys).toEqual(keys);
        const posted: { kind: string }[] = [];
        thread.workerData = workerData;
        thread.parentPort = { on() {}, close() {}, postMessage: (message: { kind: string }) => posted.push(message) };
        hashed.length = 0;
        await import("./catalog-production-maintenance-worker.js");
        expect(posted.at(-1)).toMatchObject({ kind: "result" });
        thread.workerData = null;
        const inWorker = hashedComponents();
        expect(inWorker).toContain("second");
        expect(inWorker).not.toContain("first");
        expect(inWorker).not.toContain("legacy");

        await expect(
          runProductionMaintenanceWorker(
            { kind: "backup", handle, destination: join(root, "backup") },
            { verifiedCatalogKeys: keys },
          ),
        ).rejects.toThrow("Production worker stopped");
        expect(thread.started.at(-1)).not.toHaveProperty("verifiedCatalogKeys");

        // A reader that only trusted the saved stamps has checked nothing itself.
        reader.close();
        reader = await openProductionCompositionReadStore(handle);
        expect(reader.verifiedCatalogKeys!()).toEqual([]);
        await reader.verifyNow!();
        expect(reader.verifiedCatalogKeys!().length).toBeGreaterThan(0);
        reader.close();

        // Changed modified time.
        const { atime, mtime } = statSync(candidate);
        utimesSync(candidate, atime, new Date(mtime.getTime() + 5_000));
        expect(await capture(keys)).toContain("first");
        utimesSync(candidate, atime, mtime);

        // Another file with the same bytes and time.
        copyFileSync(candidate, `${candidate}.copy`);
        renameSync(candidate, join(root, "original-candidate.sqlite"));
        renameSync(`${candidate}.copy`, candidate);
        utimesSync(candidate, atime, mtime);
        expect(await capture(keys)).toContain("first");

        // Changed size.
        chmodSync(candidate, 0o600); // published components are read-only
        appendFileSync(candidate, "x");
        await expect(capture(keys)).rejects.toThrow("Catalog size mismatch");

        // Corrupted bytes that no key covers stop the refresh itself.
        const bytes = readFileSync(join(root, "original-candidate.sqlite"));
        bytes[bytes.length - 1]! ^= 0xff;
        writeFileSync(candidate, bytes);
        await expect(
          refreshProductionComposition(handle, configuration("third"), { verifiedCatalogKeys: keys }),
        ).rejects.toThrow("Catalog hash mismatch");
      } finally {
        reader.close();
        user.close();
      }
    } finally {
      await removeCommanderProfileSetupFixture(root);
    }
  }, 180_000);
});
