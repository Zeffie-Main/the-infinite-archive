// Runs the real recovery command as its own process with a clean environment (#1930).
import { spawnSync } from "node:child_process";
import { cp, mkdir, mkdtemp, open, readdir, readFile, realpath, rename, rm, stat, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { WishlistItem } from "@mtg-tool/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createVerifiedBackup, sha256File } from "../src/backup.js";
import { prepareWishlistUserWrite } from "../src/catalog-user-writes.js";
import { type DatabaseConnection, openDatabase } from "../src/database.js";
import type { WishlistChange } from "../src/wishlist-store.js";
import { managedBackupSelectionFormat } from "./catalog-managed-backup.js";
import {
  openProductionApplicationStores,
  readProductionApplicationHandle,
  upgradeInstalledUserStore,
} from "./catalog-production-application.js";
import { createProductionCompositionBackup } from "./catalog-production-composition-backup.js";
import { runProductionManagedBackup } from "./catalog-production-managed-backup.js";
import { removeCommanderProfileSetupFixture } from "./commander-profile-setup-fixture.js";
import { createNamedCollectionFixture, type NamedCollectionFixture } from "./named-collection-api-fixture.js";

const packageRoot = fileURLToPath(new URL("..", import.meta.url));
const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));

function restore(args: string[], environment: NodeJS.ProcessEnv = {}, script = "restore-backup.ts") {
  const env: NodeJS.ProcessEnv = { ...process.env, ...environment };
  delete env.SQLITE_USE_URI;
  const { status, stdout, stderr } = spawnSync(
    process.execPath,
    ["--import", "tsx", `scripts/${script}`, ...args],
    { cwd: packageRoot, env, encoding: "utf8", windowsHide: true, timeout: 120_000 },
  );
  return { status, stdout, stderr };
}

/** Every binder, deck and wishlist row, read without the code under test. */
function savedRows(path: string) {
  const db = openDatabase(path, { readonly: true, fileMustExist: true }).sqlite;
  try {
    const tables = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND (name GLOB 'deck*' OR name GLOB 'collection_*' OR name GLOB 'named_collection*' OR name GLOB 'registered_*' OR name GLOB 'wishlist*' OR name IN ('inventory_lots','import_batches','import_rows')) ORDER BY name",
      )
      .pluck()
      .all() as string[];
    return Object.fromEntries(
      tables.map((table) => [
        table,
        db
          .prepare(`SELECT * FROM "${table}"`)
          .all()
          .map((row) => JSON.stringify(row))
          .sort(),
      ]),
    );
  } finally {
    db.close();
  }
}

/** Exit 1, one line without a stack, and a target exactly as it was. */
async function expectRefusal(args: string[], message: RegExp, environment?: NodeJS.ProcessEnv) {
  const target = args[1]!;
  const before = await readdir(target).catch(() => undefined);
  const result = restore(args, environment);
  expect(result.stderr.trim()).toMatch(message);
  expect(result.stderr.trim().split("\n")).toHaveLength(1);
  expect(result.status).toBe(1);
  expect(result.stdout).toBe("");
  expect(await readdir(target).catch(() => undefined)).toEqual(before);
}

let root: string;
let targets = 0;
const nextTarget = () => join(root, `restored-${++targets}`);

beforeAll(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "mtg-restore-")));
});
afterAll(() => removeCommanderProfileSetupFixture(root), 300_000);

describe.skipIf(process.platform !== "win32" || process.arch !== "x64")("restoring a bundle the app made", () => {
  let fixture: NamedCollectionFixture;
  let saved: ReturnType<typeof savedRows>;
  let folder: string;
  let plain: string;
  let managedFolder: string;

  beforeAll(async () => {
    fixture = await createNamedCollectionFixture({ commanderFacts: true });
    fixture.stores.close();
    const [backupDirectory, mediaDirectory] = [join(fixture.root, "b"), join(fixture.root, "m")];
    await mkdir(backupDirectory);
    await mkdir(mediaDirectory);
    const selection = join(fixture.root, "application-selection.json");
    const launched = {
      checkpoint: fixture.paths.namedCheckpoint,
      checkpointSha256: await sha256File(fixture.paths.namedCheckpoint),
    };
    await writeFile(
      selection,
      JSON.stringify({
        format: "mtg-tool-application-selection-v1",
        checkpoint: { path: launched.checkpoint, sha256: launched.checkpointSha256 },
        backupDirectory,
        mediaDirectory,
      }),
    );
    const { checkpoint, checkpointSha256, notice } = await upgradeInstalledUserStore({
      ...launched,
      repoRoot,
      environment: { MTG_TOOL_APPLICATION_SELECTION: selection },
    });
    expect(notice).toBeUndefined();
    const handle = await readProductionApplicationHandle(checkpoint, checkpointSha256);
    const stores = await openProductionApplicationStores(handle);
    try {
      const write = async (prepare: (catalog: DatabaseConnection) => WishlistChange) => {
        const lease = await stores.reader.acquire();
        try {
          const now = "2026-12-23T12:00:00.000Z";
          await stores.writer.apply(lease, prepareWishlistUserWrite(lease.connection, prepare(lease.connection), now));
        } finally {
          lease.release();
        }
      };
      const first = "00000000-0000-4000-8000-000000000001";
      const second = "00000000-0000-4000-8000-000000000002";
      await write(() => ({ type: "create", wishlistId: first, name: "Wishlist", accentColor: null, coverImage: null }));
      await write(() => ({ type: "create", wishlistId: second, name: "Trades", accentColor: "#F44336", coverImage: null }));
      // One card on both lists: any printing on the first, one exact printing and finish with a note on the second.
      for (const [index, wishlistId] of [first, second].entries())
        await write(({ sqlite }) => {
          const card = sqlite
            .prepare(
              "SELECT oracle_id AS oracleId, oracle_cards.name, printing_id AS printingId, finish FROM oracle_cards JOIN printings USING(oracle_id) JOIN printing_finishes USING(printing_id) ORDER BY printing_id, finish LIMIT 1",
            )
            .get() as Pick<WishlistItem, "oracleId" | "name" | "printingId" | "finish">;
          return {
            type: "add-item",
            wishlistId,
            expectedRevision: 0,
            itemId: `00000000-0000-4000-8000-0000000000a${index}`,
            quantity: 3 + index,
            ...card,
            ...(index ? {} : { printingId: null, finish: null }),
          };
        });
      await write(() => ({
        type: "edit-item",
        wishlistId: second,
        expectedRevision: 1,
        itemId: "00000000-0000-4000-8000-0000000000a1",
        note: "ask Sam",
      }));
    } finally {
      stores.close();
    }
    saved = savedRows(handle.userPath);

    folder = join(root, "backups");
    await mkdir(folder);
    plain = join(folder, "mtg-tool-1.bundle");
    await createProductionCompositionBackup({ ...handle, destinationDirectory: plain });

    managedFolder = join(root, "managed");
    await mkdir(managedFolder);
    await mkdir(join(root, "quarantine"));
    const managedSelection = join(root, "selection.json");
    await writeFile(managedSelection, JSON.stringify({ format: managedBackupSelectionFormat, revision: 1 }));
    await runProductionManagedBackup(
      {
        enrollment: "managed-selection",
        selection: {
          format: managedBackupSelectionFormat,
          path: managedSelection,
          sha256: await sha256File(managedSelection),
        },
        stateDirectory: join(root, "state"),
        destinationDirectory: managedFolder,
        quarantineRoot: join(root, "quarantine"),
        protectedFiles: [{ path: checkpoint, sha256: checkpointSha256, role: "config" }],
      },
      handle,
    );
  }, 300_000);
  afterAll(() => fixture?.dispose());

  async function expectRestored(source: string) {
    const target = nextTarget();
    const { status, stdout, stderr } = restore([source, target]);
    expect(stderr).toBe("");
    expect(status).toBe(0);
    const checkpoint = join(target, "store", "restoration.json");
    const checkpointSha256 = await sha256File(checkpoint);
    // The printed line is the whole next step: checkpoint, its hash and the two new folders.
    expect(stdout).toContain(
      `switch . "${checkpoint}" ${checkpointSha256} "${join(target, "backups")}" "${join(target, "media")}"`,
    );
    expect((await readdir(target)).sort()).toEqual(["backups", "media", "store"]);
    for (const table of ["inventory_lots", "named_collections", "deck_entries"])
      expect(saved[table]?.length, table).toBeGreaterThan(0);
    for (const table of ["wishlists", "wishlist_items"]) expect(saved[table], table).toHaveLength(2);
    expect(savedRows(join(target, "store", "user.sqlite"))).toEqual(saved);
    const stores = await openProductionApplicationStores(
      await readProductionApplicationHandle(checkpoint, checkpointSha256),
    );
    try {
      expect((await stores.maintenance.status()).availability).toBe("healthy");
    } finally {
      stores.close();
    }
  }

  it("restores a one-time backup, named directly or by the folder that holds it", async () => {
    await expectRestored(plain);
    await expectRestored(folder);
  });

  it("restores an automatic backup, whose card database sits outside its own folder", async () => {
    await expectRestored(managedFolder);
  });

  it("lets the operator command restore a bundle without SQLITE_USE_URI too", async () => {
    const target = nextTarget();
    const pin = await sha256File(join(plain, "backup.json"));
    const { status, stderr } = restore(["restore-bundle", plain, pin, target], {}, "catalog-production-store-cli.ts");
    expect(stderr).toBe("");
    expect(status).toBe(0);
    expect(savedRows(join(target, "user.sqlite"))).toEqual(saved);
  });

  it("asks which backup when a folder holds several", async () => {
    const second = join(folder, "mtg-tool-2.bundle");
    await cp(plain, second, { recursive: true });
    try {
      await expectRefusal([folder, nextTarget()], /holds 2 backups; name one of them: .*mtg-tool-1\.bundle, .*mtg-tool-2\.bundle/u);
    } finally {
      await rename(second, join(root, "second"));
    }
  });

  it("writes nothing for a damaged, truncated or incomplete bundle", async () => {
    const damage: [string, (bundle: string) => Promise<unknown>][] = [
      ["database", async (bundle) => {
        const path = join(bundle, "user.sqlite");
        const bytes = await readFile(path);
        bytes[bytes.length >> 1]! ^= 0xff;
        await rm(path);
        await writeFile(path, bytes);
      }],
      ["short-database", async (bundle) => {
        const path = join(bundle, "user.sqlite");
        const bytes = await readFile(path);
        await rm(path);
        await writeFile(path, bytes.subarray(0, bytes.length >> 1));
      }],
      ["short-manifest", async (bundle) => {
        const path = join(bundle, "backup.json");
        const bytes = await readFile(path);
        await rm(path);
        await writeFile(path, bytes.subarray(0, 900));
      }],
      ["no-cards", (bundle) => rm(join(bundle, "components", "legacy-catalog.sqlite"))],
    ];
    for (const [name, apply] of damage) {
      const bundle = join(root, `bad-${name}`);
      await cp(plain, bundle, { recursive: true });
      await apply(bundle);
      await expectRefusal([bundle, nextTarget()], /is damaged or incomplete/u);
    }
  });

  it("writes nothing into a folder in use, into the backup, or onto a full drive", async () => {
    const used = nextTarget();
    await mkdir(used);
    await writeFile(join(used, "keep.txt"), "keep");
    await expectRefusal([plain, used], /is not empty; choose a new or empty folder/u);
    expect(await readFile(join(used, "keep.txt"), "utf8")).toBe("keep");
    await expectRefusal([plain, join(plain, "inside")], /must be outside the backup/u);

    const full = join(root, "full-drive.mjs");
    await writeFile(
      full,
      'import fs from "node:fs/promises"; import { syncBuiltinESMExports } from "node:module"; fs.statfs = async () => ({ bavail: 1n, bsize: 4096n }); syncBuiltinESMExports();',
    );
    const empty = nextTarget();
    await mkdir(empty);
    for (const target of [nextTarget(), empty])
      await expectRefusal([plain, target], /^Not enough disk space: this restore needs \d+\.\d GB free/u, {
        NODE_OPTIONS: `--import "${new URL(`file:///${full.replaceAll("\\", "/")}`).href}"`,
      });
  });
});

describe("restoring an older single-file backup", () => {
  let backup: string;
  let saved: ReturnType<typeof savedRows>;

  beforeAll(async () => {
    const { createMigrationFixture } = await import("./catalog-migration-fixture.js");
    const work = join(root, "single");
    await mkdir(work);
    const connection = openDatabase(await createMigrationFixture(work, true, true));
    backup = join(work, "set.sqlite");
    try {
      await createVerifiedBackup(connection, backup);
    } finally {
      connection.close();
    }
    saved = savedRows(backup);
    expect(saved.inventory_lots?.length).toBeGreaterThan(0);
    expect(saved.deck_entries?.length).toBeGreaterThan(0);
  });

  it("restores into a new folder, or to the exact file name it took before", async () => {
    const target = nextTarget();
    const file = join(nextTarget(), "chosen.sqlite");
    for (const [destination, restored] of [
      [target, join(target, "main.sqlite")],
      [file, file],
    ] as const) {
      const { status, stdout, stderr } = restore([backup, destination]);
      expect(stderr).toBe("");
      expect(status).toBe(0);
      expect(stdout).toContain(`MTG_TOOL_DATABASE_PATH="${restored}"; node apps/api/dist/index.js`);
      expect(savedRows(restored)).toEqual(saved);
    }
    const size = (await stat(file)).size;
    expect(restore([backup, file]).stderr).toContain("already exists; choose a new name.");
    expect((await stat(file)).size).toBe(size);
  });

  it("writes nothing for a damaged, truncated, missing or unrelated file", async () => {
    const copy = async (name: string) => {
      const path = join(root, `${name}.sqlite`);
      await cp(backup, path);
      await cp(`${backup}.manifest.json`, `${path}.manifest.json`);
      return path;
    };
    const damaged = await copy("damaged");
    const handle = await open(damaged, "r+");
    await handle.write(Buffer.alloc(64, 0xff), 0, 64, 8192);
    await handle.close();
    await expectRefusal([damaged, nextTarget()], /is damaged or incomplete \(Backup database hash/u);
    const short = await copy("short");
    await truncate(short, (await stat(short)).size >> 1);
    await expectRefusal([short, nextTarget()], /is damaged or incomplete/u);

    const other = join(root, "notes.txt");
    await writeFile(other, "hello");
    await expectRefusal([other, nextTarget()], /is not a backup/u);
    const folder = join(root, "photos");
    await mkdir(folder);
    await expectRefusal([folder, nextTarget()], /is not a backup: it has no backup\.json/u);
    await expectRefusal([join(root, "nowhere"), nextTarget()], /There is no backup at/u);
  });
});
