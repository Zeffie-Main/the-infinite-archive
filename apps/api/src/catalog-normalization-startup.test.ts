import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createVerifiedBackup, openDatabase, sha256File } from "@mtg-tool/data";
import { createMigrationFixture } from "../../../packages/data/scripts/catalog-migration-fixture.js";
import {
  activateInitialProductionComposition,
  openProductionApplicationStores,
  readProductionApplicationHandle,
} from "../../../packages/data/scripts/catalog-production-application.js";
import { initializeProductionCatalogStore } from "../../../packages/data/scripts/catalog-production-bootstrap.js";
import { convertVerifiedCatalogBackup } from "../../../packages/data/scripts/catalog-production-conversion.js";
import { prepareLatestProductionCandidate } from "../../../packages/data/scripts/catalog-production-latest-source.js";
import { removeCommanderProfileSetupFixture } from "../../../packages/data/scripts/commander-profile-setup-fixture.js";
import { SCRYFALL_CATALOG_SOURCE_SCHEMA } from "../../../packages/data/src/catalog-source.js";
import { ScryfallClient } from "../../../packages/data/src/scryfall-client.js";
import { buildApp } from "./app.js";

process.env.SQLITE_USE_URI = "1";

describe.skipIf(process.platform !== "win32" || process.arch !== "x64")("catalog normalization at startup", () => {
  let root: string;
  let app: Awaited<ReturnType<typeof buildApp>> | undefined;
  let stores: Awaited<ReturnType<typeof openProductionApplicationStores>> | undefined;

  async function close() {
    await app?.close();
    app = undefined;
    stores?.close();
    stores = undefined;
  }

  afterEach(async () => {
    await close();
    vi.unstubAllGlobals();
    if (root) await removeCommanderProfileSetupFixture(root);
  });

  async function fixture(older = true) {
    root = await mkdtemp(join(tmpdir(), "ia-normalization-"));
    const original = openDatabase(await createMigrationFixture(root, false, true));
    const backup = join(root, "original.sqlite");
    try {
      if (older) {
        const previous = SCRYFALL_CATALOG_SOURCE_SCHEMA.replace(/\d+$/u, (version) => String(Number(version) - 1));
        original.sqlite.prepare("UPDATE source_snapshots SET source_schema=? WHERE status='active'").run(previous);
      }
      await createVerifiedBackup(original, backup);
    } finally {
      original.close();
    }
    const conversionDirectory = join(root, "converted");
    await convertVerifiedCatalogBackup({ verifiedBackupPath: backup, destinationDirectory: conversionDirectory });
    const destination = join(root, "store");
    await initializeProductionCatalogStore({
      conversionDirectory,
      destinationDirectory: destination,
      composition: true,
      commanderFacts: true,
      evidenceLayout: "legacy",
    });
    const checkpoint = join(destination, "initialization.json");
    const handle = await readProductionApplicationHandle(checkpoint, await sha256File(checkpoint));
    await activateInitialProductionComposition(handle);
    const archive = join(root, "fixture.gz");
    return {
      handle,
      candidate: {
        kind: "permitted-scryfall-archive" as const,
        directory: join(dirname(handle.userPath), "components", "authored"),
        generationId: "authored",
        compressedFilePath: archive,
        compressedSha256: await sha256File(archive),
        retrievedAt: "2026-09-28T00:00:00.000Z",
        minimumRecords: 1,
        bulkItem: {
          id: "40000000-0000-4000-8000-000000000001",
          type: "all_cards",
          name: "Offline fixture",
          updated_at: "2026-09-28T00:00:00.000Z",
          compressed_size: (await stat(archive)).size,
          jsonl_download_uri: "https://data.scryfall.io/never-requested-fixture.gz",
        },
      },
    };
  }

  async function start(f: Awaited<ReturnType<typeof fixture>>, beforeRefresh?: () => Promise<void>) {
    stores = await openProductionApplicationStores(f.handle, { candidate: f.candidate, source: "latest-scryfall" });
    const maintenance = stores.runtimeMaintenance;
    const previous = (await maintenance.status()).active!.snapshotId;
    const needsRestage = vi.fn(maintenance.needsNormalizationRestage!);
    const refresh = vi.fn(async (options: Parameters<typeof maintenance.refresh>[0]) => {
      await beforeRefresh?.();
      return maintenance.refresh(options);
    });
    app = await buildApp({
      catalogReadStore: stores.reader,
      catalogWriteStore: stores.writer,
      catalogMaintenanceStore: { ...maintenance, needsNormalizationRestage: needsRestage, refresh },
      backupDirectory: root,
      commanderRulesProfileArtifact: false,
      imageCacheDirectory: false,
      serveWeb: false,
    });
    await app.listen({ host: "127.0.0.1", port: 0 });
    return { previous, refresh, needsRestage };
  }

  async function status() {
    const response = await app!.inject({ url: "/api/catalog/status" });
    expect(response.statusCode, response.body).toBe(200);
    return response.json();
  }

  async function expectUsable(snapshotId: string) {
    expect(await status()).toMatchObject({ active: { snapshotId }, availability: "healthy" });
    const search = await app!.inject({ url: "/api/cards/search?q=Fixture" });
    expect(search.statusCode, search.body).toBe(200);
    expect(search.json().matches.length).toBeGreaterThan(0);
  }

  it("uses the active archive receipt offline and keeps the old snapshot readable until activation", async () => {
    const f = await fixture();
    const client = new ScryfallClient({
      minimumIntervalMs: 0,
      fetch: async (url) =>
        String(url) === f.candidate.bulkItem.jsonl_download_uri
          ? new Response(await readFile(f.candidate.compressedFilePath))
          : Response.json({ data: [f.candidate.bulkItem] }),
    });
    await prepareLatestProductionCandidate(f.handle.userPath, f.candidate, { client });
    await rm(f.candidate.compressedFilePath);
    const fetch = vi.fn(() => {
      throw new Error("unexpected network request");
    });
    vi.stubGlobal("fetch", fetch);

    let release!: () => void;
    const pause = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { previous, refresh } = await start(f, () => pause);
    try {
      await vi.waitFor(() => expect(refresh).toHaveBeenCalledOnce(), { timeout: 30_000 });
      await expectUsable(previous);
      const token = (await app!.inject({ url: "/api/health" })).json().writeToken;
      const duplicate = await app!.inject({
        method: "POST",
        url: "/api/catalog/refresh",
        headers: {
          origin: "http://127.0.0.1:4310",
          "content-type": "application/json",
          "x-mtg-tool-write-token": token,
        },
        payload: {},
      });
      expect(duplicate.statusCode, duplicate.body).toBe(409);
    } finally {
      release();
    }
    await vi.waitFor(async () => expect((await status()).refresh.state).toBe("succeeded"), { timeout: 30_000 });
    const lease = await stores!.reader.acquire();
    try {
      expect(lease.sourceSnapshotId).not.toBe(previous);
      expect(
        lease.connection.sqlite
          .prepare("SELECT source_schema FROM source_snapshots WHERE id=?")
          .get(lease.sourceSnapshotId),
      ).toEqual({ source_schema: SCRYFALL_CATALOG_SOURCE_SCHEMA });
      await expectUsable(lease.sourceSnapshotId);
    } finally {
      lease.release();
    }
    expect(fetch).not.toHaveBeenCalled();
  }, 120_000); // Several full catalog checks: ~30 s alone, over 60 s beside other work.

  it("keeps the catalog healthy and usable when the cache is missing", async () => {
    const f = await fixture();
    await rm(f.candidate.compressedFilePath);
    const { previous, refresh } = await start(f);
    await vi.waitFor(
      async () =>
        expect((await status()).refresh).toMatchObject({
          state: "failed",
          error: expect.stringContaining("cached archive is unavailable"),
        }),
      { timeout: 30_000 },
    );
    expect(refresh).toHaveBeenCalledOnce();
    await expectUsable(previous);
  });

  it("preserves the old snapshot on staging validation failure and attempts once on each start", async () => {
    const f = await fixture();
    f.candidate.minimumRecords = 100_000;
    let original: string | undefined;
    for (let run = 0; run < 2; run++) {
      const { previous, refresh } = await start(f);
      original ??= previous;
      expect(previous).toBe(original);
      await vi.waitFor(
        async () =>
          expect((await status()).refresh).toMatchObject({
            state: "failed",
            error: expect.stringContaining("Candidate below minimum record threshold"),
          }),
        { timeout: 30_000 },
      );
      await expectUsable(original);
      expect(refresh).toHaveBeenCalledOnce();
      await close();
    }
  }, 120_000); // Two starts with a full catalog check each: over 60 s beside other work.

  it("leaves a current snapshot alone", async () => {
    const { previous, refresh, needsRestage } = await start(await fixture(false));
    await vi.waitFor(() => expect(needsRestage).toHaveBeenCalledOnce(), { timeout: 30_000 });
    await expect(needsRestage.mock.results[0]!.value).resolves.toBe(false);
    await expectUsable(previous);
    expect((await status()).refresh.state).toBe("idle");
    expect(refresh).not.toHaveBeenCalled();
  });
});
