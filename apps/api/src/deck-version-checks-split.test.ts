import { copyFile, lstat } from "node:fs/promises";
import { join } from "node:path";
import { hasDeckVersionChecks, openDatabase, sha256File } from "@mtg-tool/data";
import {
  openProductionApplicationStores,
  readProductionApplicationHandle,
} from "../../../packages/data/scripts/catalog-production-application.js";
import {
  createProductionCompositionBackup,
  restoreProductionCompositionBackup,
} from "../../../packages/data/scripts/catalog-production-composition-backup.js";
import { createNamedCollectionFixture } from "../../../packages/data/scripts/named-collection-api-fixture.js";
import { expect, it, vi } from "vitest";
import { buildApp } from "./app.js";

process.env.SQLITE_USE_URI = "1";

async function withApp<T>(
  handle: Awaited<ReturnType<typeof readProductionApplicationHandle>>,
  use: (app: Awaited<ReturnType<typeof buildApp>>, headers: Record<string, string>) => Promise<T>,
  deckKitCardDataDir?: string,
) {
  const stores = await openProductionApplicationStores(handle);
  try {
    const app = await buildApp({
      serveWeb: false,
      deckKitCardDataDir,
      catalogReadStore: stores.reader,
      catalogWriteStore: stores.writer,
    });
    try {
      const { writeToken } = (await app.inject("/api/health")).json();
      return await use(app, { origin: "http://127.0.0.1:4310", "x-mtg-tool-write-token": writeToken });
    } finally {
      await app.close();
    }
  } finally {
    await stores.close();
  }
}

async function openRestoration(directory: string) {
  const checkpoint = join(directory, "restoration.json");
  return readProductionApplicationHandle(checkpoint, await sha256File(checkpoint));
}

it.skipIf(process.platform !== "win32" || process.arch !== "x64")(
  "upgrades a verified split-store copy, preserves checks through backup, and can restore pre-upgrade",
  async ({ onTestFinished }) => {
    const fixture = await createNamedCollectionFixture();
    onTestFinished(() => fixture.dispose());
    const source = await readProductionApplicationHandle(fixture.paths.namedCheckpoint, fixture.pins.namedCheckpoint);
    const document = await withApp(source, async (app, headers) => {
      const { catalogReview } = (await app.inject("/api/decks")).json();
      const created = await app.inject({
        method: "POST",
        url: "/api/decks",
        headers,
        payload: { title: "Stored check fixture", expectedCatalogReview: catalogReview },
      });
      expect(created.statusCode, created.body).toBe(201);
      return created.json().document;
    });
    const validation = `/api/decks/${document.deckId}/validation?versionId=${document.version.versionId}`;
    const bracket = `/api/decks/${document.deckId}/bracket`;
    await copyFile(
      new URL("../../../packages/deck-kit/test/fixtures/cards.json", import.meta.url),
      join(fixture.root, "cards.json"),
    );
    const backupDirectory = join(fixture.root, "checks-before");
    await createProductionCompositionBackup({ ...source, destinationDirectory: backupDirectory });
    const backupManifestSha256 = await sha256File(join(backupDirectory, "backup.json"));
    const upgrade = { ...source, backupDirectory, deckVersionChecksUpgrade: { backupManifestSha256 } };

    const interrupted = join(fixture.root, "checks-interrupted");
    await expect(
      restoreProductionCompositionBackup({
        ...upgrade,
        destinationDirectory: interrupted,
        fault(point) {
          if (point === "after-deck-version-checks-ddl") throw new Error("injected checks upgrade failure");
        },
      }),
    ).rejects.toThrow("injected checks upgrade failure");
    await expect(lstat(join(interrupted, "restoration.json"))).rejects.toMatchObject({ code: "ENOENT" });

    const interruptedStore = openDatabase(join(interrupted, "user.sqlite"), { readonly: true });
    try {
      expect(hasDeckVersionChecks(interruptedStore)).toBe(false);
    } finally {
      interruptedStore.close();
    }

    const destinationDirectory = join(fixture.root, "checks-upgraded");
    const upgraded = await restoreProductionCompositionBackup({ ...upgrade, destinationDirectory });
    expect(upgraded.upgrade).toMatchObject({ format: "mtg-tool-deck-version-checks-upgrade-v1" });
    const handle = await openRestoration(destinationDirectory);
    const saved = await withApp(
      handle,
      async (app, headers) => {
        expect((await app.inject(validation)).json()).toEqual({ state: "not-validated" });
        expect((await app.inject(`/api/decks/${document.deckId}`)).json().document.checks).toEqual({
          validation: { state: "not-validated" },
          bracket: null,
        });
        const response = await app.inject({
          method: "POST",
          url: `/api/decks/${document.deckId}/validation`,
          headers,
          payload: { versionId: document.version.versionId },
        });
        expect(response.statusCode, response.body).toBe(200);
        expect(response.json()).toMatchObject({ state: "evaluated", validatedAt: expect.any(String) });
        expect((await app.inject(validation)).json()).toEqual(response.json());
        const list = (await app.inject("/api/decks")).json().decks;
        expect(list.find((deck: { deckId: string }) => deck.deckId === document.deckId)).toMatchObject({
          validation: { versionId: document.version.versionId, state: response.json().result.state },
          format: "commander-paper-multiplayer",
          playableQuantity: 0,
        });
        const refresh = await app.inject({
          method: "POST",
          url: `${bracket}/refresh`,
          headers,
          payload: { versionId: document.version.versionId, refreshSpellbook: false },
        });
        expect(refresh.statusCode, refresh.body).toBe(200);
        expect(refresh.json()).toMatchObject({ status: "ok", bracketAt: expect.any(String) });
        expect((await app.inject(bracket)).json()).toEqual(refresh.json());
        const data = await import("@mtg-tool/data");
        const kit = await import("./deck-kit/analyze.js");
        const write = vi.spyOn(data, "saveDeckVersionCheck");
        const validationCompute = vi.spyOn(data, "evaluateCommanderDeckValidation");
        const bracketCompute = vi.spyOn(kit, "bracketForList");
        expect((await app.inject(`/api/decks/${document.deckId}`)).json().document.checks).toEqual({
          validation: response.json(),
          bracket: refresh.json(),
        });
        expect(write).not.toHaveBeenCalled();
        expect(validationCompute).not.toHaveBeenCalled();
        expect(bracketCompute).not.toHaveBeenCalled();
        vi.restoreAllMocks();
        return { validation: response.json(), bracket: refresh.json() };
      },
      fixture.root,
    );
    const user = openDatabase(join(destinationDirectory, "user.sqlite"));
    const original = user.sqlite
      .prepare(
        "SELECT validation_identity, bracket_identity, validation_json, bracket_json FROM deck_version_checks WHERE deck_id = ? AND version_id = ?",
      )
      .get(document.deckId, document.version.versionId) as {
      validation_identity: string;
      bracket_identity: string;
      validation_json: string;
      bracket_json: string;
    };
    user.sqlite
      .prepare(
        "UPDATE deck_version_checks SET validation_identity = 'stale', bracket_identity = 'stale' WHERE deck_id = ? AND version_id = ?",
      )
      .run(document.deckId, document.version.versionId);
    await withApp(
      handle,
      async (app) => {
        const checks = (await app.inject(`/api/decks/${document.deckId}`)).json().document.checks;
        expect(checks.validation).toMatchObject({ identityStale: true });
        expect(checks.bracket).toMatchObject({ identityStale: true });
      },
      fixture.root,
    );
    user.sqlite
      .prepare(
        "UPDATE deck_version_checks SET validation_json = '{', bracket_json = '{' WHERE deck_id = ? AND version_id = ?",
      )
      .run(document.deckId, document.version.versionId);
    await withApp(
      handle,
      async (app) => {
        const response = await app.inject(`/api/decks/${document.deckId}`);
        expect(response.statusCode).toBe(200);
        expect(response.json().document.checks).toEqual({ validation: { state: "not-validated" }, bracket: null });
      },
      fixture.root,
    );
    user.sqlite
      .prepare(
        "UPDATE deck_version_checks SET validation_identity = ?, bracket_identity = ?, validation_json = ?, bracket_json = ? WHERE deck_id = ? AND version_id = ?",
      )
      .run(
        original.validation_identity,
        original.bracket_identity,
        original.validation_json,
        original.bracket_json,
        document.deckId,
        document.version.versionId,
      );
    user.close();
    const checkedBackup = join(fixture.root, "checks-after");
    const checked = await createProductionCompositionBackup({ ...handle, destinationDirectory: checkedBackup });
    expect(checked.user.rows).toContainEqual(expect.objectContaining({ table: "deck_version_checks", rows: 1 }));
    expect(await sha256File(join(checkedBackup, "user.sqlite"))).toBe(checked.userSha256);
    const restored = join(fixture.root, "checks-restored");
    await restoreProductionCompositionBackup({
      ...handle,
      backupDirectory: checkedBackup,
      destinationDirectory: restored,
    });
    await withApp(
      await openRestoration(restored),
      async (app, headers) => {
        expect((await app.inject(validation)).json()).toEqual(saved.validation);
        expect((await app.inject(bracket)).json()).toEqual(saved.bracket);
        const { catalogReview } = (await app.inject(`/api/decks/${document.deckId}`)).json();
        const changed = structuredClone(document);
        changed.version.title = "Edited check fixture";
        const appended = await app.inject({
          method: "POST",
          url: `/api/decks/${document.deckId}/versions`,
          headers,
          payload: {
            document: changed,
            expectedActiveVersionId: document.version.versionId,
            expectedCatalogReview: catalogReview,
          },
        });
        expect(appended.statusCode, appended.body).toBe(200);
        expect((await app.inject(`/api/decks/${document.deckId}`)).json().document.checks).toEqual({
          validation: { state: "not-validated" },
          bracket: null,
        });
      },
      fixture.root,
    );

    const rollback = join(fixture.root, "checks-rollback");
    await restoreProductionCompositionBackup({ ...source, backupDirectory, destinationDirectory: rollback });
    await withApp(await openRestoration(rollback), async (app) => {
      expect((await app.inject(validation)).json()).toEqual({ state: "not-validated" });
      expect((await app.inject(`/api/decks/${document.deckId}`)).json().document).toEqual({
        ...document,
        checks: { validation: { state: "not-validated" }, bracket: null },
      });
    });
  },
  120_000,
);
