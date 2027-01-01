import { readdir, mkdir, mkdtemp, rm, copyFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createVerifiedBackup, sha256File } from "./backup.js";
import { openDatabase } from "./database.js";
import { createMigrationFixture } from "../scripts/catalog-migration-fixture.js";
import { convertVerifiedCatalogBackup } from "../scripts/catalog-production-conversion.js";
import { initializeProductionCatalogStore } from "../scripts/catalog-production-bootstrap.js";
import {
  activateInitialProductionComposition,
  readProductionApplicationHandle,
} from "../scripts/catalog-production-application.js";
import { unsealOwnedWindowsDirectory, unsealOwnedWindowsFile } from "../scripts/catalog-conversion-safety.js";
import { catalogRegistryTables } from "./catalog-reference-control.js";
import {
  ensureCatalogIdentities,
  openProductionCompositionReadStore,
  openProductionCompositionWriteStore,
  readPrintingRegistryFacts,
} from "./catalog-production-composition-read-store.js";
import type { CatalogReadLease } from "./catalog-read-store.js";
import * as catalogReadView from "./catalog-read-view.js";

const parent = fileURLToPath(new URL("../../../.local/production-identity-batching-tests/", import.meta.url));
let root: string,
  copyPath: string,
  handle: Awaited<ReturnType<typeof readProductionApplicationHandle>>,
  reader: Awaited<ReturnType<typeof openProductionCompositionReadStore>>,
  writer: ReturnType<typeof openProductionCompositionWriteStore>,
  lease: CatalogReadLease;

describe.skipIf(process.platform !== "win32" || process.arch !== "x64")("production identity batching", () => {
  beforeAll(async () => {
    await mkdir(parent, { recursive: true });
    root = await mkdtemp(join(parent, "fixture-"));
    const original = openDatabase(await createMigrationFixture(root, false, false, 40));
    const backup = join(root, "verified.sqlite");
    try {
      await createVerifiedBackup(original, backup);
    } finally {
      original.close();
    }
    const converted = join(root, "converted"),
      destination = join(root, "store");
    await convertVerifiedCatalogBackup({ verifiedBackupPath: backup, destinationDirectory: converted });
    await initializeProductionCatalogStore({
      conversionDirectory: converted,
      destinationDirectory: destination,
      composition: true,
    });
    const checkpoint = join(destination, "initialization.json");
    handle = await readProductionApplicationHandle(checkpoint, await sha256File(checkpoint));
    await activateInitialProductionComposition(handle);
    // The copied database is the same real production schema, used to exercise
    // identity insertion without advancing the live lease's reference epoch.
    copyPath = join(root, "identity-copy.sqlite");
    await copyFile(handle.userPath, copyPath);
    unsealOwnedWindowsFile(copyPath);
    reader = await openProductionCompositionReadStore(handle);
    writer = openProductionCompositionWriteStore(handle);
    lease = await reader.acquire();
  }, 120_000);

  afterAll(async () => {
    lease?.release();
    writer?.close();
    reader?.close();
    if (!root) return;
    expect(relative(parent, root)).toMatch(/^fixture-[^\\/]+$/u);
    async function unseal(path: string) {
      unsealOwnedWindowsDirectory(path);
      for (const entry of await readdir(path, { withFileTypes: true })) {
        const child = join(path, entry.name);
        if (entry.isDirectory()) await unseal(child);
        else unsealOwnedWindowsFile(child);
      }
    }
    await unseal(root);
    await rm(root, { recursive: true, force: true });
  }, 60_000);

  it("releases an unused lease without building a view", async () => {
    using buildView = vi.spyOn(catalogReadView, "createGuardedCatalogReadView");
    using close = vi.spyOn(Database.prototype, "close");
    const unused = await reader.acquire();
    try {
      expect(buildView).not.toHaveBeenCalled();
    } finally {
      unused.release();
      unused.release();
    }
    expect(buildView).not.toHaveBeenCalled();
    const closed = close.mock.contexts.filter((db) => db.name === handle.userPath);
    expect(closed).toHaveLength(1);
    expect(closed[0]!.open).toBe(false);
    expect(() => unused.connection).toThrow(/lease is released/u);
  });

  it("builds the view once and closes it and its component lease once", async () => {
    using buildView = vi.spyOn(catalogReadView, "createGuardedCatalogReadView");
    using close = vi.spyOn(Database.prototype, "close");
    const used = await reader.acquire();
    const connection = used.connection;
    try {
      expect(used.connection).toBe(connection);
      expect(buildView).toHaveBeenCalledOnce();
      expect(connection.sqlite.inTransaction).toBe(true);
      const proof = buildView.mock.calls[0]![1][0]!.lease;
      expect(() => proof.assertHeld()).not.toThrow();
    } finally {
      used.release();
      used.release();
    }
    expect(close.mock.contexts.filter((db) => db === connection.sqlite)).toHaveLength(1);
    expect(connection.sqlite.open).toBe(false);
    expect(() => buildView.mock.calls[0]![1][0]!.lease.assertHeld()).toThrow(/proof lease is released/u);
  });

  it("surfaces a guarded view failure on first access and still releases the component lease", async () => {
    const createView = catalogReadView.createGuardedCatalogReadView;
    using buildView = vi
      .spyOn(catalogReadView, "createGuardedCatalogReadView")
      .mockImplementationOnce((sqlite, components, source, art) =>
        createView(sqlite, [{ ...components[0]!, path: "unexpected.sqlite" }], source, art),
      );
    using close = vi.spyOn(Database.prototype, "close");
    const failed = await reader.acquire();
    try {
      expect(buildView).not.toHaveBeenCalled();
      expect(() => failed.connection).toThrow(/attachment differs from its guarded proof/u);
      expect(() => failed.connection).toThrow(/connection is closed/u);
      expect(buildView).toHaveBeenCalledOnce();
    } finally {
      failed.release();
      failed.release();
    }
    const [sqlite, components] = buildView.mock.calls[0]!;
    expect(sqlite.open).toBe(false);
    expect(close.mock.contexts.filter((db) => db === sqlite)).toHaveLength(1);
    expect(() => components[0]!.lease.assertHeld()).toThrow(/proof lease is released/u);
  });

  it("reads the same printing facts in one batch as one key at a time", () => {
    const sqlite = lease.connection.sqlite;
    const facts = sqlite
      .prepare("SELECT printing_id,oracle_id,oracle_id_state,oracle_id_reason FROM printings ORDER BY printing_id")
      .all() as {
      printing_id: string;
      oracle_id: string | null;
      oracle_id_state: string;
      oracle_id_reason: string | null;
    }[];
    expect(facts.length).toBeGreaterThan(40);
    const requested = [...facts.map((row) => ({ printing_id: row.printing_id })), { printing_id: "missing-printing" }];
    const batched = readPrintingRegistryFacts(sqlite, requested);
    expect(batched.has("missing-printing")).toBe(false);
    const oneAtATime = sqlite.prepare(
      "SELECT printing_id,oracle_id,oracle_id_state,oracle_id_reason FROM printings WHERE printing_id=?",
    );
    for (const fact of facts) expect(batched.get(fact.printing_id)).toEqual(oneAtATime.get(fact.printing_id));
  });

  it("writes the same identity rows for a duplicate-key registry and refuses missing or conflicting keys", async () => {
    const registry = catalogRegistry();
    const before = identityState();
    const duplicate = { ...registry, printings: [...registry.printings, { ...registry.printings[0]! }] };
    await expect(writer.apply(lease, { registry: duplicate, apply: () => true })).resolves.toBe(true);
    expect(identityState()).toEqual(before);

    const missing = {
      ...registry,
      printings: [
        ...registry.printings,
        {
          printing_id: "00000000-0000-4000-8000-000000000404",
          oracle_id: registry.oracles[0]!,
          oracle_id_state: "known",
          oracle_id_reason: null,
        },
      ],
    };
    await expect(writer.apply(lease, { registry: missing, apply: () => true })).rejects.toMatchObject({ status: 503 });
    expect(identityState()).toEqual(before);

    const conflicting = {
      ...registry,
      printings: [
        ...registry.printings,
        { ...registry.printings[0]!, oracle_id: "00000000-0000-4000-8000-000000000405" },
      ],
    };
    await expect(writer.apply(lease, { registry: conflicting, apply: () => true })).rejects.toMatchObject({
      status: 503,
    });
    expect(identityState()).toEqual(before);
  });

  it("batched ensure inserts missing identities and checks duplicate and conflicting keys", () => {
    const db = new Database(copyPath, { fileMustExist: true });
    try {
      db.pragma("foreign_keys=ON");
      db.pragma("recursive_triggers=ON");
      // The application registers this gate function on every writable
      // connection; the control trigger resolves it while preparing an insert.
      db.function("catalog_gate_authorized", () => 0);
      const oracle = db
        .prepare("SELECT oracle_id FROM catalog_oracle_identities ORDER BY oracle_id LIMIT 1")
        .pluck()
        .get();
      ensureCatalogIdentities(db, "catalog_oracle_identities", [{ oracle_id: "other-oracle" }], ["oracle_id"]);
      const printing = {
        printing_id: "00000000-0000-4000-8000-000000000105",
        oracle_id: oracle,
        oracle_id_state: "known",
        oracle_id_reason: null,
      };
      ensureCatalogIdentities(db, "catalog_printing_identities", [printing], ["printing_id"]);
      const stored = () =>
        db.prepare("SELECT * FROM catalog_printing_identities WHERE printing_id=?").get(printing.printing_id);
      expect(stored()).toEqual(printing);
      expect(
        db
          .prepare("SELECT count(*) FROM catalog_printing_identities WHERE printing_id=?")
          .pluck()
          .get(printing.printing_id),
      ).toBe(1);

      // An identical duplicate is one reviewed row, not a conflict.
      ensureCatalogIdentities(db, "catalog_printing_identities", [printing, { ...printing }], ["printing_id"]);
      expect(stored()).toEqual(printing);
      expect(() =>
        ensureCatalogIdentities(
          db,
          "catalog_printing_identities",
          [printing, { ...printing, oracle_id: "other-oracle" }],
          ["printing_id"],
        ),
      ).toThrow("Conflicting local catalog identity");
      expect(stored()).toEqual(printing);

      ensureCatalogIdentities(
        db,
        "catalog_finish_identities",
        [{ printing_id: printing.printing_id, finish: "nonfoil" }],
        ["printing_id", "finish"],
      );
      ensureCatalogIdentities(
        db,
        "catalog_image_identities",
        [{ printing_id: printing.printing_id, face_index: 1 }],
        ["printing_id", "face_index"],
      );
      expect(
        db
          .prepare("SELECT printing_id,finish FROM catalog_finish_identities WHERE printing_id=? ORDER BY finish")
          .all(printing.printing_id),
      ).toEqual([{ printing_id: printing.printing_id, finish: "nonfoil" }]);
      expect(
        db
          .prepare("SELECT printing_id,face_index FROM catalog_image_identities WHERE printing_id=?")
          .all(printing.printing_id),
      ).toEqual([{ printing_id: printing.printing_id, face_index: 1 }]);
    } finally {
      db.close();
    }
  });

  function catalogRegistry() {
    const sqlite = lease.connection.sqlite;
    const printings = sqlite
      .prepare(
        `SELECT p.printing_id,p.oracle_id,p.oracle_id_state,p.oracle_id_reason FROM printings p
        WHERE p.oracle_id IS NOT NULL AND EXISTS(SELECT 1 FROM printing_finishes f WHERE f.printing_id=p.printing_id)
        ORDER BY p.printing_id`,
      )
      .all() as {
      printing_id: string;
      oracle_id: string | null;
      oracle_id_state: string;
      oracle_id_reason: string | null;
    }[];
    const finishes = sqlite
      .prepare(
        `SELECT f.printing_id,f.finish FROM printing_finishes f
        WHERE f.printing_id IN (SELECT value FROM json_each(?)) ORDER BY f.printing_id,f.finish`,
      )
      .all(JSON.stringify(printings.map((row) => row.printing_id))) as { printing_id: string; finish: string }[];
    return {
      oracles: [...new Set(printings.map((row) => row.oracle_id!))],
      printings,
      finishes,
      images: [],
    };
  }

  function identityState() {
    const db = new Database(handle.userPath, { readonly: true, fileMustExist: true });
    try {
      return Object.fromEntries([
        ...catalogRegistryTables.map((table) => [table, db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()]),
        ["catalog_reference_control", db.prepare("SELECT * FROM catalog_reference_control").all()],
      ]);
    } finally {
      db.close();
    }
  }
});
