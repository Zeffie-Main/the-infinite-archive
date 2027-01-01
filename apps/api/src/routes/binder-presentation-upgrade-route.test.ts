// Authored production fixture: an upgraded store where a browser-local cover's
// image identity is not yet projected into the user store. The child owns the
// native fixture so SQLITE_USE_URI=1 is set before the SQLite binding loads.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { openDatabase } from "../../../../packages/data/src/database.js";
import { sha256File } from "../../../../packages/data/src/backup.js";
import {
  catalogSchemaSha256,
  validateCatalogReferenceControl,
} from "../../../../packages/data/src/catalog-reference-control.js";
import { productionCompositionExtensionFor } from "../../../../packages/data/src/catalog-production-activation.js";
import {
  openProductionCompositionReadStore,
  openProductionCompositionWriteStore,
} from "../../../../packages/data/src/catalog-production-composition-read-store.js";
import { upgradeBinderPresentationSchema } from "../../../../packages/data/src/named-collection-presentation-upgrade.js";
import { createNamedCollectionFixture } from "../../../../packages/data/scripts/named-collection-api-fixture.js";
import { readProductionApplicationHandle } from "../../../../packages/data/scripts/catalog-production-application.js";
import { buildApp } from "../app.js";

const childFlag = "--authored-binder-presentation-upgrade-child";

async function runChild() {
  const fixture = await createNamedCollectionFixture();
  let app: Awaited<ReturnType<typeof buildApp>> | undefined;
  let reader: Awaited<ReturnType<typeof openProductionCompositionReadStore>> | undefined;
  let writer: ReturnType<typeof openProductionCompositionWriteStore> | undefined;
  let succeeded = false;
  try {
    const checkpointPath = fixture.paths.namedCheckpoint;
    const checkpoint = JSON.parse(await readFile(checkpointPath, "utf8")) as {
      controls: { format: string; storeId: string; originUserSha256: string; schemaSha256: string };
      userFile: string;
      legacy: { identity: { path: string } };
    };
    const userPath = join(dirname(checkpointPath), checkpoint.userFile);
    const legacy = openDatabase(join(dirname(checkpointPath), checkpoint.legacy.identity.path), { readonly: true });
    const coverImage = legacy.sqlite
      .prepare("SELECT printing_id,face_index FROM printing_images WHERE normal_uri_state='known' LIMIT 1")
      .get() as { printing_id: string; face_index: number };
    assert(coverImage, "Fixture catalog must carry a known image");
    const catalogFaces = legacy.sqlite
      .prepare("SELECT face_index FROM printing_images WHERE printing_id=?")
      .all(coverImage.printing_id) as { face_index: number }[];
    legacy.close();
    const cover = `/api/images/${coverImage.printing_id}/${coverImage.face_index}/normal`;
    // A syntactically valid face the verified reader does not carry; the
    // user-store assertion below proves neither store holds it.
    const absentFace = [19, 20, 18, 17, 16].find((face) => !catalogFaces.some((row) => row.face_index === face));
    assert(absentFace !== undefined, "Fixture catalog must leave a face absent");
    const absentCover = `/api/images/${coverImage.printing_id}/${absentFace}/normal`;

    // The store predates the presentation facet, and the cover's image identity
    // is only in the catalog component until the write registers it.
    const user = openDatabase(userPath);
    try {
      user.sqlite.pragma("foreign_keys=ON");
      user.sqlite.pragma("recursive_triggers=ON");
      validateCatalogReferenceControl(user.sqlite, checkpoint.controls, productionCompositionExtensionFor(user.sqlite));
      assert.equal(
        user.sqlite
          .prepare("DELETE FROM catalog_image_identities WHERE printing_id=? AND face_index=?")
          .run(coverImage.printing_id, coverImage.face_index).changes,
        1,
      );
      assert.equal(
        user.sqlite
          .prepare("SELECT 1 FROM catalog_image_identities WHERE printing_id=? AND face_index=?")
          .get(coverImage.printing_id, absentFace),
        undefined,
        "Absent-face cover must be absent from the user store",
      );
      user.sqlite.exec("DROP TABLE named_collection_presentations");
      const previous = { ...checkpoint.controls, schemaSha256: catalogSchemaSha256(user.sqlite) };
      const upgraded = upgradeBinderPresentationSchema(user.sqlite, previous);
      await writeFile(checkpointPath, `${JSON.stringify({ ...checkpoint, controls: upgraded.controls }, null, 2)}\n`);
    } finally {
      user.close();
    }

    const pin = await sha256File(checkpointPath);
    const handle = await readProductionApplicationHandle(checkpointPath, pin);
    reader = await openProductionCompositionReadStore(handle);
    writer = openProductionCompositionWriteStore(handle);
    app = await buildApp({
      catalogReadStore: reader,
      catalogWriteStore: writer,
      catalogDatabasePath: false,
      serveWeb: false,
      imageCacheDirectory: false,
    });
    await app.listen({ host: "127.0.0.1", port: 0 });
    const health = (await app.inject({ url: "/api/health" })).json() as { writeToken: string };
    const headers = {
      host: "127.0.0.1:4310",
      origin: "http://127.0.0.1:4311",
      "x-mtg-tool-write-token": health.writeToken,
    };
    const overview = async () =>
      (
        (await app!.inject({ method: "GET", url: "/api/collection/named/collections", headers })).json() as {
          collections: {
            collectionId: string;
            displayName: string;
            accentColor: string | null;
            coverImage: string | null;
          }[];
        }
      ).collections;
    const names = new Map((await overview()).map((row) => [row.collectionId, row.displayName]));
    const patch = async (collectionId: string, payload: Record<string, unknown>, status: number) => {
      const response = await app!.inject({
        method: "PATCH",
        url: `/api/collection/named/collections/${collectionId}`,
        headers,
        payload: {
          displayName: names.get(collectionId),
          expectedDisplayName: names.get(collectionId),
          ...payload,
        },
      });
      assert.equal(response.statusCode, status, `PATCH ${JSON.stringify(payload)}: ${response.body}`);
      return response;
    };
    const presentations = async (collectionId: string) =>
      (await overview()).find((row) => row.collectionId === collectionId);

    for (const collectionId of [fixture.ids.idA, fixture.ids.manualId]) {
      const painted = await patch(collectionId, { accentColor: "#F44336" }, 200);
      assert.deepEqual(painted.json(), {
        collectionId,
        displayName: names.get(collectionId),
        accentColor: "#F44336",
        coverImage: null,
      });
      assert.equal((await presentations(collectionId))?.accentColor, "#F44336", "Colour did not read back");
      await patch(collectionId, { accentColor: null }, 200);
      assert.equal((await presentations(collectionId))?.accentColor, null, "Cleared colour did not read back");
    }

    const invalid = await patch(fixture.ids.idA, { accentColor: "#123456" }, 400);
    assert.equal((invalid.json() as { code?: string }).code, "binder-accent-color-invalid");

    // The dialog re-sends a carried-over cover with a colour edit; the write
    // must register that cover's printing and face instead of failing its FK.
    const covered = await patch(fixture.ids.idA, { accentColor: "#03A9F4", coverImage: cover }, 200);
    assert.deepEqual(covered.json(), {
      collectionId: fixture.ids.idA,
      displayName: names.get(fixture.ids.idA),
      accentColor: "#03A9F4",
      coverImage: cover,
    });
    assert.equal((await presentations(fixture.ids.idA))?.coverImage, cover, "Cover did not read back");

    // A cover face in neither store is refused with the typed 4xx, never a 500,
    // and the binder keeps the presentation it already had.
    const refused = await patch(fixture.ids.idA, { coverImage: absentCover }, 400);
    const refusedBody = refused.json() as { code?: string; error?: string };
    assert.equal(refusedBody.code, "binder-cover-image-unavailable");
    assert.ok(refusedBody.error, "Refusal must carry a clear message");
    assert.equal((await presentations(fixture.ids.idA))?.coverImage, cover, "Refusal changed the stored cover");
    succeeded = true;
  } finally {
    await app?.close().catch(() => undefined);
    writer?.close();
    reader?.close();
    if (succeeded) await fixture.dispose();
  }
}

if (process.argv.includes(childFlag)) {
  await runChild().catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
    process.exitCode = 1;
  });
} else {
  const { describe, expect, it } = await import("vitest");
  describe.skipIf(process.platform !== "win32" || process.arch !== "x64")("upgraded binder presentation store", () => {
    it("edits an upgraded store's colour and registers a carried-over cover", () => {
      const child = spawnSync(process.execPath, ["--import", "tsx", fileURLToPath(import.meta.url), childFlag], {
        env: { ...process.env, SQLITE_USE_URI: "1" },
        windowsHide: true,
        encoding: "utf8",
        timeout: 178_000,
        maxBuffer: 4 * 1024 * 1024,
      });
      expect(child.status, child.stderr || child.stdout).toBe(0);
    }, 180_000);
  });
}
