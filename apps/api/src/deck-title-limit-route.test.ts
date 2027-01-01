import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DECK_TITLE_MAX_LENGTH } from "@mtg-tool/shared";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "./app.js";

let app: FastifyInstance | undefined;
const temporaryDirectories: string[] = [];

afterEach(async () => {
  await app?.close();
  app = undefined;
  await Promise.all(temporaryDirectories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

describe("deck title length routes", () => {
  it("keeps a 500-character deck beside a normal one through list, open, rename and delete; 501 is refused", async () => {
    const directory = await mkdtemp(join(tmpdir(), "mtg-tool-api-deck-title-"));
    temporaryDirectories.push(directory);
    app = await buildApp({ serveWeb: false, catalogDatabasePath: join(directory, "catalog.sqlite") });
    const host = "127.0.0.1:4310";
    const origin = `http://${host}`;
    const token = (await app.inject({ url: "/api/health", headers: { host } })).json().writeToken as string;
    const headers = { host, origin, "content-type": "application/json", "x-mtg-tool-write-token": token };
    const longTitle = "x".repeat(DECK_TITLE_MAX_LENGTH);

    const normal = await app.inject({
      method: "POST",
      url: "/api/decks",
      headers,
      payload: { title: "Normal deck" },
    });
    expect(normal.statusCode, normal.body).toBe(201);
    const normalId = normal.json().document.deckId as string;
    const normalBefore = await app.inject({ url: `/api/decks/${normalId}`, headers: { host } });
    expect(normalBefore.statusCode, normalBefore.body).toBe(200);

    const long = await app.inject({ method: "POST", url: "/api/decks", headers, payload: { title: longTitle } });
    expect(long.statusCode, long.body).toBe(201);
    expect(long.json().document.version.title).toBe(longTitle);
    const longId = long.json().document.deckId as string;

    const tooLong = await app.inject({
      method: "POST",
      url: "/api/decks",
      headers,
      payload: { title: `${longTitle}x` },
    });
    expect(tooLong.statusCode, tooLong.body).toBe(400);
    expect(tooLong.json().error).toContain(String(DECK_TITLE_MAX_LENGTH));

    const listed = await app.inject({ url: "/api/decks", headers: { host } });
    expect(listed.statusCode, listed.body).toBe(200);
    expect(listed.json().decks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ deckId: normalId, title: "Normal deck" }),
        expect.objectContaining({ deckId: longId, title: longTitle }),
      ]),
    );

    const opened = await app.inject({ url: `/api/decks/${longId}`, headers: { host } });
    expect(opened.statusCode, opened.body).toBe(200);
    expect(opened.json().document.version.title).toBe(longTitle);
    const versionId = opened.json().document.version.versionId as string;

    const refusedRename = await app.inject({
      method: "PUT",
      url: `/api/decks/${longId}/presentation`,
      headers,
      payload: { title: `${longTitle}x`, expectedActiveVersionId: versionId, artwork: null },
    });
    expect(refusedRename.statusCode, refusedRename.body).toBe(400);

    const renamedTitle = "y".repeat(DECK_TITLE_MAX_LENGTH);
    const renamed = await app.inject({
      method: "PUT",
      url: `/api/decks/${longId}/presentation`,
      headers,
      payload: { title: renamedTitle, expectedActiveVersionId: versionId, artwork: null },
    });
    expect(renamed.statusCode, renamed.body).toBe(200);
    expect(renamed.json().document.version.title).toBe(renamedTitle);

    const deleted = await app.inject({
      method: "DELETE",
      url: `/api/decks/${longId}`,
      headers,
      payload: { expectedActiveVersionId: renamed.json().document.version.versionId },
    });
    expect(deleted.statusCode, deleted.body).toBe(204);

    const after = await app.inject({ url: "/api/decks", headers: { host } });
    expect(after.statusCode, after.body).toBe(200);
    expect(after.json().decks).toEqual([expect.objectContaining({ deckId: normalId, title: "Normal deck" })]);
    const normalAfter = await app.inject({ url: `/api/decks/${normalId}`, headers: { host } });
    expect(normalAfter.statusCode, normalAfter.body).toBe(200);
    expect(normalAfter.json().document).toEqual(normalBefore.json().document);
  });
});
