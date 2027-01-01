// Commander profile automatic activation and advance against actual production
// stores. The parent Vitest entry spawns one child Node process with
// SQLITE_USE_URI=1, creates one authored fixture under .local, and removes only
// that fixture after verifying the child. No private data or source path leaves
// the child through an HTTP response.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync, gzipSync } from "node:zlib";
import type { CatalogReadLease, CatalogReadStore, CatalogUserWritePlan, CatalogWriteStore } from "@mtg-tool/data";
import {
  type CommanderProfileSetupStatus,
  commanderProfileCheckResponseSchema,
  commanderProfileSetupStatusSchema,
} from "@mtg-tool/shared";
import type { FastifyInstance, InjectOptions } from "fastify";
import type { ProductionStores } from "../../../packages/data/scripts/named-collection-api-fixture.js";

const childFlag = "--authored-commander-profile-activation-child";

const expected = {
  autoInstalledOnOpen: true,
  missingCandidateStaysInactive: true,
  autoInstalledAfterCatalogActivationWithoutIndependentFacts: true,
  datedSourceShown: true,
  identicalInputNoop: true,
  futurePendingNoWrite: true,
  deckOpenAndValidateNoWrite: true,
  modernInstalledBesideCommander: true,
  advanceAfterFactsChange: true,
  derivedEditionCreated: true,
  failureKeepsLastGood: true,
  recoverableRetry: true,
  noCatalogTypedReason: true,
  noBindingTypedReason: true,
  upgradeRequiredTypedReason: true,
  scryfallAutoInstalled: true,
  scryfallIdenticalNoop: true,
  scryfallFailureKeepsLastGood: true,
  scryfallNoReviewedRestrictionsRefused: true,
  offlineStartServes: true,
  refreshFailureKeepsProfilePin: true,
  refreshAdvancesInstalledProfile: true,
};

async function runChild() {
  const fixtureModule = await import("../../../packages/data/scripts/commander-profile-setup-fixture.js");
  const namedModule = await import("../../../packages/data/scripts/named-collection-api-fixture.js");
  const appModule = await import("../../../packages/data/scripts/catalog-production-application.js");
  const { sha256File } = await import("../../../packages/data/src/backup.js");
  const { catalogSchemaSha256 } = await import("../../../packages/data/src/catalog-reference-control.js");
  const { openDatabase, commanderRulesProfileArtifactSchema } = await import("@mtg-tool/data");
  const { buildApp } = await import("./app.js");
  const { loadBundledCommanderRulesProfileArtifact } = await import("./bundled-commander-profile.js");

  const parentDir = fileURLToPath(new URL("../../../.local/commander-profile-activation-api/", import.meta.url));
  await mkdir(parentDir, { recursive: true });
  const root = await mkdtemp(join(parentDir, "fixture-"));
  assert.equal(resolve(dirname(root)), resolve(parentDir), "Child root must be a direct child of its parent");
  assert(basename(root).startsWith("fixture-"), "Child root must have the authored prefix");

  const results: Partial<typeof expected> = {};
  const apps = new Set<FastifyInstance>();
  const stores = new Set<ProductionStores>();
  let currentStores: ProductionStores | undefined;
  let succeeded = false;
  let failNextWriter = false;

  try {
    const fixture = await fixtureModule.createCommanderProfileSetupFixture(root);
    assert.equal(resolve(dirname(root)), resolve(parentDir), "Fixture root escaped its parent");

    const reader: CatalogReadStore = {
      async acquire() {
        return currentStores!.reader.acquire();
      },
    };
    const writer: CatalogWriteStore = {
      async apply<T>(lease: CatalogReadLease, plan: CatalogUserWritePlan<T>): Promise<T> {
        if (failNextWriter) {
          failNextWriter = false;
          return currentStores!.writer.apply(lease, {
            registry: plan.registry,
            apply(user) {
              plan.apply(user);
              throw new Error("Injected failure after actual profile write");
            },
          });
        }
        return currentStores!.writer.apply(lease, plan);
      },
    };

    const baseOptions = {
      catalogReadStore: reader,
      catalogWriteStore: writer,
      serveWeb: false as const,
      imageCacheDirectory: false as const,
      catalogDatabasePath: false as const,
      commanderRulesProfileArtifact: fixture.artifact,
      now: () => new Date("2026-10-10T12:00:00.000Z"),
    };
    const statusUrl = "/api/commander-profile/status";
    const checkUrl = "/api/commander-profile/check";

    async function openApp(overrides: Record<string, unknown> = {}) {
      const app = await buildApp({ ...baseOptions, ...overrides });
      apps.add(app);
      const health = await app.inject({ url: "/api/health" });
      assert.equal(health.statusCode, 200);
      const token = health.json().writeToken as string;
      return {
        app,
        token,
        headers: {
          host: "127.0.0.1:4310",
          origin: "http://127.0.0.1:4310",
          "content-type": "application/json",
          "x-mtg-tool-write-token": token,
        },
      };
    }
    type Owner = Awaited<ReturnType<typeof openApp>>;

    async function snapshot() {
      const lease = await currentStores!.reader.acquire();
      try {
        return namedModule.namedCollectionFixtureSnapshotOf(lease.connection);
      } finally {
        lease.release();
      }
    }
    async function req(owner: Owner, options: InjectOptions, status: number) {
      const response = await owner.app.inject(options);
      assert.equal(response.statusCode, status, `${options.method ?? "GET"} ${String(options.url)}: ${response.body}`);
      assert.equal(response.headers["cache-control"], "no-store");
      return response;
    }
    async function readStatus(owner: Owner): Promise<CommanderProfileSetupStatus> {
      return commanderProfileSetupStatusSchema.parse((await req(owner, { url: statusUrl }, 200)).json());
    }
    function activeOf(status: CommanderProfileSetupStatus) {
      assert(status.active !== null, "Expected an active Commander rules profile");
      return status.active;
    }
    async function waitForActive(owner: Owner) {
      const deadline = Date.now() + 15_000;
      for (;;) {
        const status = await readStatus(owner);
        if (status.active && status.activation?.lastCheckedAt) return status;
        if (Date.now() > deadline) throw new Error("Timed out waiting for automatic Commander profile activation");
        await new Promise((continueWaiting) => setTimeout(continueWaiting, 25));
      }
    }

    const catalogOnlyRoot = join(root, "catalog-only");
    await mkdir(catalogOnlyRoot);
    const catalogOnly = await fixtureModule.createCommanderProfileSetupFixture(catalogOnlyRoot);
    const user = openDatabase(catalogOnly.handle.userPath, { fileMustExist: true });
    try {
      user.sqlite
        .prepare("UPDATE commander_fact_snapshots SET status='superseded' WHERE id=?")
        .run(catalogOnly.factsSourceSnapshotId);
    } finally {
      user.close();
    }
    const catalogOnlyStores = await appModule.openProductionApplicationStores(catalogOnly.handle);
    currentStores = catalogOnlyStores;
    stores.add(catalogOnlyStores);

    const missingOwner = await openApp({ commanderRulesProfileArtifact: false });
    await missingOwner.app.listen({ host: "127.0.0.1", port: 0 });
    for (let attempt = 0; ; attempt += 1) {
      const status = await readStatus(missingOwner);
      if (status.activation?.lastCheckedAt) {
        assert.equal(status.active, null);
        assert.equal(status.activation.reason, "candidate-unavailable");
        break;
      }
      assert(attempt < 600, "Timed out waiting for the missing-candidate result");
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    await missingOwner.app.close();
    apps.delete(missingOwner.app);
    results.missingCandidateStaysInactive = true;

    // Simulate completed catalog maintenance against the authored active catalog.
    const refreshOwner = await openApp({
      backupDirectory: catalogOnlyRoot,
      catalogMaintenanceStore: {
        status: () => catalogOnlyStores.maintenance.status(),
        refresh: async () => ({ snapshotId: catalogOnly.catalogSourceSnapshotId, reusedActiveSnapshot: false }),
      },
    });
    assert.equal((await readStatus(refreshOwner)).active, null);
    await req(
      refreshOwner,
      { method: "POST", url: "/api/catalog/refresh", headers: refreshOwner.headers, payload: {} },
      202,
    );
    const installedAfterRefresh = await waitForActive(refreshOwner);
    assert.equal(activeOf(installedAfterRefresh).factsSourceSnapshotId, null);
    assert.equal(installedAfterRefresh.activation?.outcome, "applied");
    await refreshOwner.app.close();
    apps.delete(refreshOwner.app);
    catalogOnlyStores.close();
    stores.delete(catalogOnlyStores);
    results.autoInstalledAfterCatalogActivationWithoutIndependentFacts = true;

    currentStores = await appModule.openProductionApplicationStores(fixture.handle);
    stores.add(currentStores);

    // 1. A fresh store installs the bundled eligible profile on app open without
    // an acknowledgement, and the status carries the dated source.
    const autoOwner = await openApp();
    await autoOwner.app.listen({ host: "127.0.0.1", port: 0 });
    const installedOnOpen = await waitForActive(autoOwner);
    const installedActive = activeOf(installedOnOpen);
    assert.equal(installedActive.effectiveDate, fixture.artifact.effectiveDate);
    assert(installedActive.sources.every((source) => source.declaredEffectiveDate === fixture.artifact.effectiveDate));
    assert.equal(installedOnOpen.activation?.outcome, "applied");
    assert(installedOnOpen.activation?.lastCheckedAt);
    assert(!JSON.stringify(installedOnOpen).includes(root));
    results.autoInstalledOnOpen = true;
    results.datedSourceShown = true;

    // 2. An identical check is a no-op: no profile, head, journal or catalog change.
    {
      const before = await snapshot();
      const checked = commanderProfileCheckResponseSchema.parse(
        (await req(autoOwner, { method: "POST", url: checkUrl, headers: autoOwner.headers, payload: {} }, 200)).json(),
      );
      assert.equal(checked.outcome, "no-op");
      assert.equal(checked.reason, null);
      assert.deepEqual(await snapshot(), before);
      results.identicalInputNoop = true;
    }

    // 3. Opening a deck and its validation report is read-only for the rules profile.
    {
      const list = (await req(autoOwner, { url: "/api/decks" }, 200)).json() as {
        catalogReview: unknown;
      };
      const created = (
        await req(
          autoOwner,
          {
            method: "POST",
            url: "/api/decks",
            headers: autoOwner.headers,
            payload: { title: "Activation read-only deck", expectedCatalogReview: list.catalogReview },
          },
          201,
        )
      ).json() as { document: { deckId: string } };
      const deckId = created.document.deckId;
      const before = await snapshot();
      await req(autoOwner, { url: "/api/decks" }, 200);
      await req(autoOwner, { url: `/api/decks/${deckId}/validation` }, 200);
      assert.deepEqual(await snapshot(), before);
      results.deckOpenAndValidateNoWrite = true;
    }

    // 3b. A store that already has Commander rules gets the bundled Modern rules on
    // the next open; the Commander head and status stay as they were.
    {
      const modern = await loadBundledCommanderRulesProfileArtifact("modern-2026-09-25-v1.json");
      const heads = async () => {
        const lease = await currentStores!.reader.acquire();
        try {
          return lease.connection.sqlite
            .prepare("SELECT format, profile_id FROM commander_rules_profile_heads ORDER BY format")
            .all() as { format: string; profile_id: string }[];
        } finally {
          lease.release();
        }
      };
      const before = await heads();
      assert.equal(before.length, 1);
      const modernOwner = await openApp({ modernRulesProfileArtifact: modern });
      await modernOwner.app.listen({ host: "127.0.0.1", port: 0 });
      const deadline = Date.now() + 15_000;
      while ((await heads()).length < 2) {
        assert(Date.now() < deadline, "Timed out waiting for the Modern profile");
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      const installed = await heads();
      assert.deepEqual(installed[0], before[0]);
      assert.equal(installed[1]!.format, "modern-paper");
      assert.equal(activeOf(await readStatus(modernOwner)).profileId, installedActive.profileId);
      const checked = await snapshot();
      await req(modernOwner, { method: "POST", url: checkUrl, headers: modernOwner.headers, payload: {} }, 200);
      assert.deepEqual(await snapshot(), checked);
      await modernOwner.app.close();
      apps.delete(modernOwner.app);
      results.modernInstalledBesideCommander = true;
    }

    // 4. A future dated candidate is pending and moves nothing before its date.
    {
      const future = structuredClone(fixture.artifact);
      future.effectiveDate = "2027-01-01";
      future.sources = future.sources.map((source) => ({ ...source, declaredEffectiveDate: "2027-01-01" }));
      const futureOwner = await openApp({ commanderRulesProfileArtifact: future });
      const before = await snapshot();
      const checked = commanderProfileCheckResponseSchema.parse(
        (
          await req(futureOwner, { method: "POST", url: checkUrl, headers: futureOwner.headers, payload: {} }, 200)
        ).json(),
      );
      assert.equal(checked.outcome, "pending");
      assert.equal(checked.pending?.effectiveDate, "2027-01-01");
      const status = await readStatus(futureOwner);
      assert.equal(status.activation?.pending?.effectiveDate, "2027-01-01");
      assert.equal(activeOf(status).factsSourceSnapshotId, fixture.factsSourceSnapshotId);
      assert.deepEqual(await snapshot(), before);
      results.futurePendingNoWrite = true;
    }

    // 5. Refresh independent facts, then an installed profile offers advance and
    // the advance creates a derived edition pinned to the new facts.
    for (const app of apps) await app.close();
    apps.clear();
    currentStores.close();
    stores.delete(currentStores);
    {
      const rulesConfigurationPath = join(root, "rules.json");
      const rulesConfiguration = JSON.parse(await readFile(rulesConfigurationPath, "utf8")) as {
        archive: { path: string; sha256: string; bulkItem: Record<string, unknown> };
        [key: string]: unknown;
      };
      const rows = gunzipSync(await readFile(rulesConfiguration.archive.path))
        .toString("utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      const extra = {
        ...rows[0],
        id: "91000000-0000-4000-8000-000000000001",
        oracle_id: "92000000-0000-4000-8000-000000000002",
        name: "Authored Advance Fact",
      };
      const archivePath = join(root, "oracle-advance.gz");
      const archiveBytes = gzipSync([...rows, extra].map((row) => JSON.stringify(row)).join("\n") + "\n");
      await writeFile(archivePath, archiveBytes, { flag: "wx" });
      const nextConfigurationPath = join(root, "rules-advance.json");
      await writeFile(
        nextConfigurationPath,
        JSON.stringify({
          ...rulesConfiguration,
          archive: {
            ...rulesConfiguration.archive,
            path: archivePath,
            sha256: await sha256File(archivePath),
            bulkItem: {
              ...rulesConfiguration.archive.bulkItem,
              updated_at: "2026-10-06T00:00:00Z",
              compressed_size: archiveBytes.length,
            },
          },
        }),
        { flag: "wx" },
      );
      const configuration = await appModule.readProductionRulesDataConfiguration(
        nextConfigurationPath,
        await sha256File(nextConfigurationPath),
        fixture.handle,
      );
      const refreshStores = await appModule.openProductionApplicationStores(fixture.handle, undefined, configuration);
      let nextFactsSourceSnapshotId: string;
      try {
        nextFactsSourceSnapshotId = (await refreshStores.maintenance.refreshRulesData!({})).snapshotId;
      } finally {
        refreshStores.close();
      }
      assert.notEqual(nextFactsSourceSnapshotId, fixture.factsSourceSnapshotId);
      currentStores = await appModule.openProductionApplicationStores(fixture.handle);
      stores.add(currentStores);

      const beforeFailedAdvance = await snapshot();
      failNextWriter = true;
      const failedAdvanceOwner = await openApp({ commanderScryfallProfile: async () => ({ state: "unchanged" }) });
      await failedAdvanceOwner.app.listen({ host: "127.0.0.1", port: 0 });
      for (let attempt = 0; ; attempt += 1) {
        const status = await readStatus(failedAdvanceOwner);
        if (status.activation?.outcome === "failed") {
          assert(status.activation.reason);
          assert.equal(activeOf(status).factsSourceSnapshotId, fixture.factsSourceSnapshotId);
          break;
        }
        assert(attempt < 600, "Automatic failure was not reported");
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      await failedAdvanceOwner.app.close();
      apps.delete(failedAdvanceOwner.app);
      assert.deepEqual(await snapshot(), beforeFailedAdvance);

      const advanceOwner = await openApp({ commanderScryfallProfile: async () => ({ state: "unchanged" }) });
      await advanceOwner.app.listen({ host: "127.0.0.1", port: 0 });
      let afterAdvance: CommanderProfileSetupStatus;
      for (let attempt = 0; ; attempt += 1) {
        afterAdvance = await readStatus(advanceOwner);
        if (afterAdvance.active?.factsSourceSnapshotId === nextFactsSourceSnapshotId) break;
        assert(attempt < 600, `Automatic advance did not finish: ${JSON.stringify(afterAdvance.activation)}`);
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      const advanced = activeOf(afterAdvance);
      assert.equal(advanced.effectiveDate, fixture.artifact.effectiveDate);
      assert(advanced.sources.length > 0);
      assert(advanced.profileId.includes("+pin-"));
      assert.equal(afterAdvance.activation?.advanceAvailable, false);
      await advanceOwner.app.close();
      apps.delete(advanceOwner.app);
      const beforeSecondStart = await snapshot();
      const secondOwner = await openApp();
      await secondOwner.app.listen({ host: "127.0.0.1", port: 0 });
      await waitForActive(secondOwner);
      await secondOwner.app.close();
      apps.delete(secondOwner.app);
      assert.deepEqual(await snapshot(), beforeSecondStart);
      results.advanceAfterFactsChange = true;
      results.derivedEditionCreated = true;

      // 6. A failed activation keeps the advanced profile and reports a recoverable reason.
      const newer = structuredClone(fixture.artifact);
      newer.effectiveDate = "2026-10-05";
      newer.sources = newer.sources.map((source) => ({
        ...source,
        declaredEffectiveDate: "2026-10-05",
        url: `${source.url}?v=2`,
      }));
      const failOwner = await openApp({ commanderRulesProfileArtifact: newer });
      const beforeFailure = await snapshot();
      failNextWriter = true;
      await req(failOwner, { method: "POST", url: checkUrl, headers: failOwner.headers, payload: {} }, 500);
      const afterFailure = await readStatus(failOwner);
      assert.equal(afterFailure.activation?.outcome, "failed");
      assert(afterFailure.activation?.reason);
      assert.equal(activeOf(afterFailure).factsSourceSnapshotId, nextFactsSourceSnapshotId);
      assert.deepEqual(await snapshot(), beforeFailure);
      results.failureKeepsLastGood = true;

      const retried = commanderProfileCheckResponseSchema.parse(
        (await req(failOwner, { method: "POST", url: checkUrl, headers: failOwner.headers, payload: {} }, 200)).json(),
      );
      assert.equal(retried.outcome, "applied");
      assert.equal(activeOf(await readStatus(failOwner)).effectiveDate, "2026-10-05");
      results.recoverableRetry = true;
    }

    // 7. A changed Scryfall-derived set installs silently on open, an identical
    // set is a no-op, and a bad snapshot keeps the last good profile.
    {
      const scryfallArtifact = commanderRulesProfileArtifactSchema.parse({
        schemaVersion: 1,
        profileId: "commander-scryfall-oracle-cards-v1",
        format: "commander-paper-multiplayer",
        effectiveDate: "2026-10-10",
        updatePolicy: "new-profile-on-source-change",
        sources: [
          {
            kind: "scryfall-oracle-cards",
            url: "https://api.scryfall.com/bulk-data",
            retrievedAt: "2026-10-10T09:00:00.000Z",
            declaredEffectiveDate: "2026-10-10",
            contentSha256: "f".repeat(64),
          },
        ],
        bannedEnglishNames: [fixture.artifact.bannedEnglishNames[0]!],
        gameChangerEnglishNames: ["Changer One"],
        conditionalRestrictions: [],
      });
      let forwardedRestrictions: unknown;
      const scryfallOwner = await openApp({
        commanderScryfallProfile: async ({
          previous,
          conditionalRestrictions,
        }: {
          previous: unknown;
          conditionalRestrictions: unknown;
        }) => {
          forwardedRestrictions = conditionalRestrictions;
          return previous ? { state: "unchanged" } : { state: "candidate", artifact: scryfallArtifact };
        },
      });
      await scryfallOwner.app.listen({ host: "127.0.0.1", port: 0 });
      for (let attempt = 0; attempt < 600; attempt += 1) {
        const status = await readStatus(scryfallOwner);
        if (status.active?.effectiveDate === "2026-10-10" && status.activation?.lastCheckedAt) break;
        if (attempt === 599) throw new Error("Timed out waiting for the Scryfall profile install");
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      const scryfallStatus = await readStatus(scryfallOwner);
      assert.equal(activeOf(scryfallStatus).effectiveDate, "2026-10-10");
      assert.equal(activeOf(scryfallStatus).sources[0]?.kind, "scryfall-oracle-cards");
      assert.equal(scryfallStatus.activation?.outcome, "applied");
      assert.deepEqual(forwardedRestrictions, fixture.artifact.conditionalRestrictions);
      results.scryfallAutoInstalled = true;

      const identical = commanderProfileCheckResponseSchema.parse(
        (
          await req(scryfallOwner, { method: "POST", url: checkUrl, headers: scryfallOwner.headers, payload: {} }, 200)
        ).json(),
      );
      assert.equal(identical.outcome, "no-op");
      assert.equal(activeOf(await readStatus(scryfallOwner)).effectiveDate, "2026-10-10");
      results.scryfallIdenticalNoop = true;

      const beforeFailure = await snapshot();
      const failedOwner = await openApp({
        commanderScryfallProfile: async () => ({ state: "failed", reason: "archive-hash-mismatch" }),
      });
      const failed = commanderProfileCheckResponseSchema.parse(
        (
          await req(failedOwner, { method: "POST", url: checkUrl, headers: failedOwner.headers, payload: {} }, 200)
        ).json(),
      );
      assert.equal(failed.outcome, "failed");
      assert.equal(failed.reason, "scryfall-archive-hash-mismatch");
      assert.equal(activeOf(await readStatus(failedOwner)).effectiveDate, "2026-10-10");
      assert.deepEqual(await snapshot(), beforeFailure);
      results.scryfallFailureKeepsLastGood = true;

      // Without a reviewed Wizards artifact there is no source for companion-only
      // restrictions, so the Scryfall candidate is refused rather than derived empty.
      const beforeNoReviewed = await snapshot();
      let derivedWithoutReviewed = false;
      const noReviewedOwner = await openApp({
        commanderRulesProfileArtifact: false,
        commanderScryfallProfile: async () => {
          derivedWithoutReviewed = true;
          return undefined;
        },
      });
      const refusedNoReviewed = commanderProfileCheckResponseSchema.parse(
        (
          await req(
            noReviewedOwner,
            { method: "POST", url: checkUrl, headers: noReviewedOwner.headers, payload: {} },
            200,
          )
        ).json(),
      );
      assert.equal(refusedNoReviewed.outcome, "failed");
      assert.equal(refusedNoReviewed.reason, "scryfall-conditional-restrictions-unavailable");
      assert.equal(derivedWithoutReviewed, false);
      assert.deepEqual(await snapshot(), beforeNoReviewed);
      results.scryfallNoReviewedRestrictionsRefused = true;

      // No Scryfall archive and no network: the app starts, keeps the last good
      // profile and treats the older bundled candidate as not newer.
      const offlineOwner = await openApp();
      await offlineOwner.app.listen({ host: "127.0.0.1", port: 0 });
      for (let attempt = 0; attempt < 600; attempt += 1) {
        const status = await readStatus(offlineOwner);
        if (status.activation?.lastCheckedAt) break;
        if (attempt === 599) throw new Error("Timed out waiting for the offline Commander profile check");
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      const offlineStatus = await readStatus(offlineOwner);
      assert.equal(offlineStatus.state, "available");
      assert.equal(offlineStatus.activation?.outcome, "older");
      assert.equal(activeOf(offlineStatus).effectiveDate, "2026-10-10");
      results.offlineStartServes = true;
    }

    // 8. Missing catalog and missing binding each report a typed reason and write nothing.
    {
      const before = await snapshot();
      const noCatalog = await openApp({ catalogReadStore: undefined, catalogWriteStore: undefined });
      const response = await req(
        noCatalog,
        { method: "POST", url: checkUrl, headers: noCatalog.headers, payload: {} },
        503,
      );
      assert.equal(response.json().code, "catalog-unavailable");
      assert.deepEqual(await snapshot(), before);
      results.noCatalogTypedReason = true;

      const noBinding = await openApp({
        catalogReadStore: undefined,
        catalogWriteStore: undefined,
        catalogDatabasePath: join(root, "legacy.sqlite"),
      });
      const bindingResponse = await req(
        noBinding,
        { method: "POST", url: checkUrl, headers: noBinding.headers, payload: {} },
        503,
      );
      assert.equal(bindingResponse.json().code, "catalog-review-unavailable");
      assert.deepEqual(await snapshot(), before);
      results.noBindingTypedReason = true;
    }

    // 9. A card-data refresh with an installed profile advances its pin to newer
    // facts without an open check; a failed advance keeps the pin and the refresh
    // itself still succeeds.
    {
      for (const app of apps) await app.close();
      apps.clear();
      currentStores.close();
      stores.delete(currentStores);
      const rulesConfigurationPath = join(root, "rules.json");
      const rulesConfiguration = JSON.parse(await readFile(rulesConfigurationPath, "utf8")) as {
        archive: { path: string; sha256: string; bulkItem: Record<string, unknown> };
        [key: string]: unknown;
      };
      const rows = gunzipSync(await readFile(join(root, "oracle-advance.gz")))
        .toString("utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      const extra = {
        ...rows[rows.length - 1],
        id: "91000000-0000-4000-8000-000000000003",
        oracle_id: "92000000-0000-4000-8000-000000000004",
        name: "Authored Refresh Fact",
      };
      const archivePath = join(root, "oracle-refresh.gz");
      const archiveBytes = gzipSync([...rows, extra].map((row) => JSON.stringify(row)).join("\n") + "\n");
      await writeFile(archivePath, archiveBytes, { flag: "wx" });
      const nextConfigurationPath = join(root, "rules-refresh.json");
      await writeFile(
        nextConfigurationPath,
        JSON.stringify({
          ...rulesConfiguration,
          archive: {
            ...rulesConfiguration.archive,
            path: archivePath,
            sha256: await sha256File(archivePath),
            bulkItem: {
              ...rulesConfiguration.archive.bulkItem,
              updated_at: "2026-10-08T00:00:00Z",
              compressed_size: archiveBytes.length,
            },
          },
        }),
        { flag: "wx" },
      );
      const configuration = await appModule.readProductionRulesDataConfiguration(
        nextConfigurationPath,
        await sha256File(nextConfigurationPath),
        fixture.handle,
      );
      const refreshStores = await appModule.openProductionApplicationStores(fixture.handle, undefined, configuration);
      let newerFactsSourceSnapshotId: string;
      try {
        newerFactsSourceSnapshotId = (await refreshStores.maintenance.refreshRulesData!({})).snapshotId;
      } finally {
        refreshStores.close();
      }
      currentStores = await appModule.openProductionApplicationStores(fixture.handle);
      stores.add(currentStores);
      const maintenanceStore = {
        status: () => currentStores!.maintenance.status(),
        refresh: async () => ({ snapshotId: fixture.catalogSourceSnapshotId, reusedActiveSnapshot: false }),
      };
      const refreshOptions = {
        backupDirectory: root,
        catalogMaintenanceStore: maintenanceStore,
        commanderScryfallProfile: async () => ({ state: "unchanged" as const }),
      };
      async function refreshAndWait(owner: Owner) {
        await req(owner, { method: "POST", url: "/api/catalog/refresh", headers: owner.headers, payload: {} }, 202);
        for (let attempt = 0; ; attempt += 1) {
          const status = (await req(owner, { url: "/api/catalog/status" }, 200)).json() as {
            refresh: { state: string };
          };
          if (status.refresh.state !== "running") return status.refresh.state;
          assert(attempt < 600, "Timed out waiting for the catalog refresh");
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
      }

      const beforeFailure = await snapshot();
      const failedRefreshOwner = await openApp(refreshOptions);
      const pinnedBeforeRefresh = activeOf(await readStatus(failedRefreshOwner));
      assert(pinnedBeforeRefresh.factsSourceSnapshotId);
      assert.notEqual(pinnedBeforeRefresh.factsSourceSnapshotId, newerFactsSourceSnapshotId);
      failNextWriter = true;
      assert.equal(await refreshAndWait(failedRefreshOwner), "succeeded");
      const afterFailedRefresh = await readStatus(failedRefreshOwner);
      assert.equal(afterFailedRefresh.activation?.outcome, "failed");
      assert(afterFailedRefresh.activation?.reason);
      const activeAfterFailure = activeOf(afterFailedRefresh);
      assert.equal(activeAfterFailure.factsSourceSnapshotId, pinnedBeforeRefresh.factsSourceSnapshotId);
      assert.equal(activeAfterFailure.catalogSourceSnapshotId, pinnedBeforeRefresh.catalogSourceSnapshotId);
      assert.deepEqual(await snapshot(), beforeFailure);
      await failedRefreshOwner.app.close();
      apps.delete(failedRefreshOwner.app);
      results.refreshFailureKeepsProfilePin = true;

      const successOwner = await openApp(refreshOptions);
      assert.equal(await refreshAndWait(successOwner), "succeeded");
      const afterRefresh = await readStatus(successOwner);
      const advancedActive = activeOf(afterRefresh);
      assert.equal(advancedActive.factsSourceSnapshotId, newerFactsSourceSnapshotId);
      assert.equal(afterRefresh.activation?.outcome, "applied");
      assert.equal(afterRefresh.activation?.advanceAvailable, false);
      await successOwner.app.close();
      apps.delete(successOwner.app);
      results.refreshAdvancesInstalledProfile = true;
    }

    // 10. A store without the activation journal reports an upgrade reason and
    // writes nothing. This is last because it removes the journal from the fixture.
    {
      for (const app of apps) await app.close();
      apps.clear();
      currentStores.close();
      stores.delete(currentStores);
      const checkpointPath = join(root, "store", "initialization.json");
      const checkpoint = JSON.parse(await readFile(checkpointPath, "utf8")) as {
        controls: { schemaSha256: string };
        [key: string]: unknown;
      };
      const source = openDatabase(fixture.handle.userPath, { fileMustExist: true });
      try {
        source.sqlite.exec("DROP TABLE commander_profile_activations");
        checkpoint.controls.schemaSha256 = catalogSchemaSha256(source.sqlite);
      } finally {
        source.close();
      }
      await writeFile(checkpointPath, JSON.stringify(checkpoint));
      const updatedHandle = await appModule.readProductionApplicationHandle(
        checkpointPath,
        await sha256File(checkpointPath),
      );
      currentStores = await appModule.openProductionApplicationStores(updatedHandle);
      stores.add(currentStores);
      const owner = await openApp();
      const before = await snapshot();
      const response = await req(owner, { method: "POST", url: checkUrl, headers: owner.headers, payload: {} }, 409);
      assert.equal(response.json().code, "activation-upgrade-required");
      assert.deepEqual(await snapshot(), before);
      const status = await readStatus(owner);
      assert.equal(status.activation?.outcome, "failed");
      assert.equal(status.activation?.reason, "activation-upgrade-required");
      results.upgradeRequiredTypedReason = true;
    }

    assert.deepEqual(results, expected, "Coverage flags must follow their actual assertions");
    succeeded = true;
    process.stdout.write(`${JSON.stringify(results)}\n`);
  } finally {
    for (const app of apps) await app.close();
    for (const store of stores) store.close();
    if (succeeded) {
      assert.equal(resolve(dirname(root)), resolve(parentDir), "Cleanup parent mismatch");
      await fixtureModule.removeCommanderProfileSetupFixture(root);
    } else {
      try {
        await writeFile(join(root, "failure-receipt.json"), JSON.stringify({ flags: results }, null, 2), {
          flag: "wx",
        });
      } catch {
        // Best-effort; no source paths or raw errors are printed through the API.
      }
    }
  }
}

if (process.argv.includes(childFlag)) {
  await runChild().catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
    process.exitCode = 1;
  });
} else {
  const { expect, it } = await import("vitest");
  it("activates eligible Commander rules on open and advances an installed profile", () => {
    const child = spawnSync(process.execPath, ["--import", "tsx", fileURLToPath(import.meta.url), childFlag], {
      env: { ...process.env, SQLITE_USE_URI: "1" },
      windowsHide: true,
      encoding: "utf8",
      timeout: 178000,
      maxBuffer: 4 * 1024 * 1024,
    });
    expect(child.status, child.stderr || child.stdout).toBe(0);
    expect(JSON.parse(child.stdout.trim())).toEqual(expected);
  }, 180000);
}
