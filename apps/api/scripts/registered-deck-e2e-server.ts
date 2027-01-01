// Authored browser fixture for the copy-owned registered-deck dialogs.
// It creates an isolated new-format store (registered_decks facet, no ledger)
// under .local and serves the built web bundle on a loopback port. It never
// reads or writes the selected app store and never uses ports 4310/4311.
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  createDeck,
  createEmptyNamedCollection,
  installNamedCollectionSchema,
  installRegisteredDeckSchema,
  migrateDatabase,
  openDatabase,
  registerDeck,
} from "@mtg-tool/data";
import { type DeckDocument, type DeckPreferenceSnapshot, deckDocumentSchema, neutralSocialPolicy } from "@mtg-tool/shared";
import { buildApp } from "../src/app.js";

const execFileAsync = promisify(execFile);
const root = fileURLToPath(new URL("../../..", import.meta.url));
const lifecycleHelper = join(root, "scripts", "browser-fixture-lifecycle.mjs");
const PORT = Number(process.env.MTG_REGISTERED_DECK_E2E_PORT ?? "4314");
if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65535 || PORT === 4310 || PORT === 4311) {
  throw new Error("Invalid registered-deck e2e port; refusing live ports 4310/4311");
}
const OWNER_TICKET = "IA96";
const PRODUCER = "apps/api/scripts/registered-deck-e2e-server.ts";
const BUDGET_BYTES = 64 * 1024 ** 2;
const owner = process.env.MTG_REGISTERED_DECK_E2E_OWNER?.trim() ?? "";
const handoffPath = process.env.MTG_REGISTERED_DECK_E2E_HANDOFF?.trim() ?? "";
const runId = process.env.MTG_REGISTERED_DECK_E2E_RUN_ID?.trim() ?? "";
const managed = owner !== "";
let artifactId: string | undefined;
let fixtureDirectory: string | undefined;

async function lifecycle(command: string, args: string[]): Promise<Record<string, unknown>> {
  const { stdout } = await execFileAsync(process.execPath, [lifecycleHelper, command, ...args], {
    cwd: root,
    windowsHide: true,
    maxBuffer: 2 * 1024 * 1024,
    timeout: 120_000,
  });
  return JSON.parse(stdout) as Record<string, unknown>;
}

type FixtureClosure =
  | { ok: true; state: string; destination?: string }
  | { ok: false; state: string; path: string; reason: string };

// The lifecycle reports a refused close as JSON with ok:false, not a non-zero exit.
// Return that outcome so every caller can surface the exact retained path.
async function closeArtifact(status: "passed" | "failed" | "cancelled"): Promise<FixtureClosure> {
  if (!artifactId || !fixtureDirectory)
    return {
      ok: false,
      state: "unknown",
      path: fixtureDirectory ?? "(unregistered)",
      reason: "no registered fixture",
    };
  try {
    const result = await lifecycle("close", [
      "--path",
      fixtureDirectory,
      "--id",
      artifactId,
      "--producer",
      PRODUCER,
      "--budget-bytes",
      String(BUDGET_BYTES),
      "--status",
      status,
    ]);
    if (result.ok === true)
      return {
        ok: true,
        state: String(result.state ?? "closed"),
        destination: result.destination ? String(result.destination) : undefined,
      };
    const path = typeof result.sourcePath === "string" ? result.sourcePath : fixtureDirectory;
    const reason =
      typeof result.reason === "string" ? result.reason : `lifecycle returned ${String(result.state ?? "no result")}`;
    process.stderr.write(`Browser fixture retained at ${path}: ${reason}\n`);
    return { ok: false, state: String(result.state ?? "retained"), path, reason };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    process.stderr.write(`Browser fixture closure failed; retained at ${fixtureDirectory}: ${reason}\n`);
    return { ok: false, state: "retained", path: fixtureDirectory, reason };
  }
}

function closureError(label: string, error: unknown, closed: FixtureClosure): Error {
  const detail = closed.ok
    ? `registered fixture quarantined${closed.destination ? ` at ${closed.destination}` : ""}`
    : `registered fixture RETAINED at ${closed.path}: ${closed.reason}`;
  return new Error(`${label}: ${error instanceof Error ? error.message : String(error)}; ${detail}`);
}
const at = "2026-11-01T12:00:00.000Z";
const unknown = { state: "unknown", reason: "not-provided" } as const;
const preferences: DeckPreferenceSnapshot = {
  schemaVersion: 1,
  budget: unknown,
  collectionMode: { state: "known", value: "owned-only" },
  availability: { state: "known", value: "preserve-assembled" },
  strategy: unknown,
  normalizedStrategyTags: unknown,
  powerIntent: unknown,
  complexity: unknown,
  proxies: { state: "known", value: "disallow" },
  infiniteCombos: unknown,
  tutors: unknown,
  reservedList: unknown,
  protectedCards: [],
  dislikedCards: [],
  printingChoices: {
    gameMedium: "paper",
    preferredLanguages: { state: "known", value: ["en"] },
    allowedFinishes: unknown,
    conditions: unknown,
  },
  socialPolicy: neutralSocialPolicy(),
};

const cards = [
  { oracle: "40000000-0000-4000-8000-000000000001", printing: "50000000-0000-4000-8000-000000000001", name: "Ayli, Eternal Pilgrim" },
  { oracle: "40000000-0000-4000-8000-000000000002", printing: "50000000-0000-4000-8000-000000000002", name: "Brakk, the Fist of Progress" },
  { oracle: "40000000-0000-4000-8000-000000000003", printing: "50000000-0000-4000-8000-000000000003", name: "Ciri, the Shadow" },
  { oracle: "40000000-0000-4000-8000-000000000004", printing: "50000000-0000-4000-8000-000000000004", name: "Dina, Soul Steeper" },
];
/** The optional Build fixture card. It is only seeded when the registration spec runs. */
const buildCard = {
  oracle: "40000000-0000-4000-8000-000000000005",
  printing: "50000000-0000-4000-8000-000000000005",
  name: "Unfiled Witness",
};
/** A second unregistered deck whose card is in no binder, for the all-missing path. */
const emptyCard = {
  oracle: "40000000-0000-4000-8000-000000000006",
  printing: "50000000-0000-4000-8000-000000000006",
  name: "Unfiled Absence",
};
/** A third bound deck/binder pair: return to Collections after Build and the tile must re-read. */
const staleCard = {
  oracle: "40000000-0000-4000-8000-000000000007",
  printing: "50000000-0000-4000-8000-000000000007",
  name: "Stale Count Witness",
};
/** A deck naming one printing while the only owned copy is a foil of another, for Build (#684). */
const foilCard = {
  oracle: "40000000-0000-4000-8000-000000000008",
  printing: "50000000-0000-4000-8000-000000000008",
  alternate: "50000000-0000-4000-8000-000000000009",
  name: "Foil Witness",
};
const buildDeckIndex = cards.length;
const emptyDeckIndex = buildDeckIndex + 1;
const staleDeckIndex = emptyDeckIndex + 1;
const foilDeckIndex = staleDeckIndex + 1;
const buildCollectionId = "70000000-0000-4000-8000-000000000005";
const staleCollectionId = "70000000-0000-4000-8000-000000000007";
const foilCollectionId = "70000000-0000-4000-8000-000000000008";
const documentCards = [...cards, buildCard, emptyCard, staleCard, foilCard];

const WITH_BUILD_FIXTURE = process.env.MTG_REGISTERED_DECK_E2E_BINDER === "1";

function document(index: number, title: string, quantity = 2): DeckDocument {
  const card = documentCards[index]!;
  return deckDocumentSchema.parse({
    schemaVersion: 1,
    deckId: `10000000-0000-4000-8000-00000000000${index + 1}`,
    createdAt: at,
    version: {
      versionId: `20000000-0000-4000-8000-00000000000${index + 1}`,
      revision: 1,
      previousVersionId: null,
      createdAt: at,
      title,
      format: "commander-paper-multiplayer",
      notes: "",
      preferences,
      entries: [
        {
          entryId: `30000000-0000-4000-8000-00000000000${index + 1}`,
          board: "mainboard",
          quantity,
          name: card.name,
          identity: { state: "known", oracleId: card.oracle },
          printing: { state: "printing", printingId: card.printing, finish: { state: "exact", value: "nonfoil" } },
        },
      ],
    },
  });
}

async function main() {
  const parent = managed
    ? join(root, ".local", "managed-artifacts")
    : join(root, ".local", "registered-deck-e2e");
  await mkdir(parent, { recursive: true });
  // The run id in the directory name lets teardown find this run's registry
  // entry even when the handoff write never completed.
  const fixturePrefix = managed ? `browser-registered-deck-${runId ? `${runId}-` : ""}` : "run-";
  const directory = await mkdtemp(join(parent, fixturePrefix));
  fixtureDirectory = directory;
  if (managed) {
    const begun = await lifecycle("adopt", [
      "--path",
      directory,
      "--producer",
      PRODUCER,
      "--budget-bytes",
      String(BUDGET_BYTES),
    ]);
    artifactId = String(begun.id);
    // The ownership probe can fail or time out, so record the exact registered
    // fixture before serving; the harness closes this path/id on any failure.
    if (handoffPath) {
      try {
        await writeFile(
          handoffPath,
          `${JSON.stringify({ path: directory, id: artifactId, pid: process.pid })}\n`,
          "utf8",
        );
      } catch (error) {
        // Without the handoff the harness cannot find this fixture, so close it here.
        throw closureError("Fixture handoff write failed", error, await closeArtifact("failed"));
      }
    }
  }
  const databasePath = join(directory, "fixture.sqlite");
  const connection = openDatabase(databasePath);
  try {
    migrateDatabase(connection);
    connection.sqlite.pragma("recursive_triggers=ON");
    connection.sqlite.transaction(() => {
      connection.sqlite.exec(`
        CREATE TABLE catalog_reference_control(id INTEGER PRIMARY KEY, reference_epoch INTEGER NOT NULL, gate_state TEXT NOT NULL);
        INSERT INTO catalog_reference_control VALUES (1, 0, 'healthy');
        CREATE TABLE catalog_image_identities(printing_id TEXT NOT NULL, face_index INTEGER NOT NULL,
          PRIMARY KEY(printing_id, face_index));
        INSERT INTO catalog_image_identities VALUES ('11111111-1111-4111-8111-111111111111', -1);
      `);
      installNamedCollectionSchema(connection.sqlite);
      installRegisteredDeckSchema(connection.sqlite);
      connection.sqlite.exec(`
        CREATE TABLE catalog_printing_identities(printing_id TEXT PRIMARY KEY NOT NULL, oracle_id TEXT,
          oracle_id_state TEXT NOT NULL, oracle_id_reason TEXT, UNIQUE(printing_id, oracle_id));
      `);
    })();
    connection.sqlite.exec(`
      INSERT INTO source_snapshots (id, provider, feed, provider_updated_at, provider_updated_state,
        provider_updated_reason, retrieved_at, content_sha256, source_schema, status)
      VALUES ('fixture-snapshot', 'fixture', 'all-cards', '${at}', 'known', NULL, '${at}', '${"a".repeat(64)}', 'fixture-v1', 'active');
    `);
    for (const [index, card] of documentCards.entries()) {
      if (index === foilDeckIndex && !WITH_BUILD_FIXTURE) continue;
      connection.sqlite
        .prepare(`
          INSERT INTO oracle_cards (oracle_id, name, layout, color_identity_json, schema_version, source_snapshot_id)
          VALUES (?, ?, 'normal', '[]', 1, 'fixture-snapshot')
        `)
        .run(card.oracle, card.name);
      connection.sqlite
        .prepare(`
          INSERT INTO printings (printing_id, oracle_id, oracle_id_state, oracle_id_reason, name, set_code,
            set_name, collector_number, language, released_at, released_at_state, released_at_reason, rarity,
            rarity_state, rarity_reason, games_json, schema_version, source_snapshot_id)
          VALUES (?, ?, 'known', NULL, ?, 'tst', 'Test Set', ?, 'en', '2026-01-01', 'known', NULL, 'rare',
            'known', NULL, '["paper"]', 1, 'fixture-snapshot')
        `)
        .run(card.printing, card.oracle, card.name, String(index + 1));
      connection.sqlite
        .prepare("INSERT INTO printing_finishes (printing_id, finish) VALUES (?, 'nonfoil')")
        .run(card.printing);
      connection.sqlite
        .prepare(`
          INSERT INTO printing_images (
            printing_id, face_index, image_status, small_uri, small_uri_state, small_uri_reason,
            normal_uri, normal_uri_state, normal_uri_reason, source_snapshot_id
          ) VALUES (?, -1, 'highres_scan', ?, 'known', NULL, ?, 'known', NULL, 'fixture-snapshot')
        `)
        .run(
          card.printing,
          `https://fixture.invalid/small/${card.printing}.svg`,
          `https://fixture.invalid/normal/${card.printing}.svg`,
        );
      connection.sqlite.prepare("INSERT INTO catalog_image_identities VALUES (?, -1)").run(card.printing);
      if ([buildDeckIndex, emptyDeckIndex, staleDeckIndex, foilDeckIndex].includes(index)) continue;
      const deck = document(index, card.name);
      createDeck(connection, deck);
      // Register without a binder selection, then seed the deck's own collection
      // directly: this fixture has no user binder, so Move must create Unfiled.
      registerDeck(connection, {
        deckId: deck.deckId,
        builtVersionId: deck.version.versionId,
        registeredAt: at,
      });
      const collectionId = connection.sqlite
        .prepare("SELECT collection_id FROM registered_decks WHERE deck_id = ?")
        .pluck()
        .get(deck.deckId) as string;
      const namespace = connection.sqlite
        .prepare("SELECT source_namespace FROM named_collections WHERE id = ?")
        .pluck()
        .get(collectionId) as string;
      const snapshotId = connection.sqlite
        .prepare("SELECT active_snapshot_id FROM collection_source_heads WHERE source_namespace = ?")
        .pluck()
        .get(namespace) as string;
      const lotId = randomUUID();
      connection.sqlite
        .prepare(`
          INSERT INTO inventory_lots (id, oracle_id, printing_id, finish, condition, language, quantity,
            source_kind, source_namespace, created_at)
          VALUES (?, ?, ?, 'nonfoil', 'near mint', 'en', 2, 'manual', ?, ?)
        `)
        .run(lotId, card.oracle, card.printing, namespace, at);
      connection.sqlite
        .prepare("INSERT INTO collection_snapshot_lots (snapshot_id, inventory_lot_id) VALUES (?, ?)")
        .run(snapshotId, lotId);
    }
    if (WITH_BUILD_FIXTURE) {
      // An unregistered deck and one binder with two of its three required copies,
      // so Build registers owned copies and the missing entry creates nothing.
      const card = documentCards[buildDeckIndex]!;
      createDeck(connection, document(buildDeckIndex, "Unregistered Fixture", 3));
      // All-missing: this deck's only card is in no binder at all.
      createDeck(connection, document(emptyDeckIndex, "Unregistered Empty Fixture", 1));
      const snapshotId = randomUUID();
      connection.sqlite.transaction(() =>
        createEmptyNamedCollection(connection.sqlite, {
          collectionId: buildCollectionId,
          sourceNamespace: `collection-${buildCollectionId}`,
          snapshotId,
          displayName: "Binder",
          createdAt: at,
        }),
      )();
      const lotId = randomUUID();
      connection.sqlite
        .prepare(`
          INSERT INTO inventory_lots (id, oracle_id, printing_id, finish, condition, language, quantity,
            source_kind, source_namespace, created_at)
          VALUES (?, ?, ?, 'nonfoil', 'near mint', 'en', 2, 'manual', ?, ?)
        `)
        .run(lotId, card.oracle, card.printing, `collection-${buildCollectionId}`, at);
      connection.sqlite
        .prepare("INSERT INTO collection_snapshot_lots (snapshot_id, inventory_lot_id) VALUES (?, ?)")
        .run(snapshotId, lotId);
      // A third bound pair: its overview tile is asserted after a Build from the deck route.
      const stale = documentCards[staleDeckIndex]!;
      createDeck(connection, document(staleDeckIndex, "Stale Count Fixture", 2));
      const staleSnapshotId = randomUUID();
      connection.sqlite.transaction(() =>
        createEmptyNamedCollection(connection.sqlite, {
          collectionId: staleCollectionId,
          sourceNamespace: `collection-${staleCollectionId}`,
          snapshotId: staleSnapshotId,
          displayName: "Stale Binder",
          createdAt: at,
        }),
      )();
      const staleLotId = randomUUID();
      connection.sqlite
        .prepare(`
          INSERT INTO inventory_lots (id, oracle_id, printing_id, finish, condition, language, quantity,
            source_kind, source_namespace, created_at)
          VALUES (?, ?, ?, 'nonfoil', 'near mint', 'en', 2, 'manual', ?, ?)
        `)
        .run(staleLotId, stale.oracle, stale.printing, `collection-${staleCollectionId}`, at);
      connection.sqlite
        .prepare("INSERT INTO collection_snapshot_lots (snapshot_id, inventory_lot_id) VALUES (?, ?)")
        .run(staleSnapshotId, staleLotId);
      createDeck(connection, document(foilDeckIndex, "Foil Copy Fixture", 1));
      connection.sqlite.exec(`
        INSERT INTO printings (printing_id, oracle_id, oracle_id_state, oracle_id_reason, name, set_code,
          set_name, collector_number, language, released_at, released_at_state, released_at_reason, rarity,
          rarity_state, rarity_reason, games_json, schema_version, source_snapshot_id)
        VALUES ('${foilCard.alternate}', '${foilCard.oracle}', 'known', NULL, '${foilCard.name}', 'alt',
          'Alternate Set', '9', 'en', '2026-02-01', 'known', NULL, 'rare', 'known', NULL, '["paper"]', 1,
          'fixture-snapshot');
        INSERT INTO printing_finishes (printing_id, finish) VALUES ('${foilCard.alternate}', 'foil');
        INSERT INTO printing_images (printing_id, face_index, image_status, small_uri, small_uri_state,
          small_uri_reason, normal_uri, normal_uri_state, normal_uri_reason, source_snapshot_id)
        VALUES ('${foilCard.alternate}', -1, 'highres_scan', 'https://fixture.invalid/small/alt.svg', 'known',
          NULL, 'https://fixture.invalid/normal/alt.svg', 'known', NULL, 'fixture-snapshot');
        INSERT INTO catalog_image_identities VALUES ('${foilCard.alternate}', -1);
      `);
      const foilSnapshotId = randomUUID();
      connection.sqlite.transaction(() =>
        createEmptyNamedCollection(connection.sqlite, {
          collectionId: foilCollectionId,
          sourceNamespace: `collection-${foilCollectionId}`,
          snapshotId: foilSnapshotId,
          displayName: "Foil Binder",
          createdAt: at,
        }),
      )();
      const foilLotId = randomUUID();
      connection.sqlite
        .prepare(`
          INSERT INTO inventory_lots (id, oracle_id, printing_id, finish, condition, language, quantity,
            source_kind, source_namespace, created_at)
          VALUES (?, ?, ?, 'foil', 'near mint', 'en', 1, 'manual', ?, ?)
        `)
        .run(foilLotId, foilCard.oracle, foilCard.alternate, `collection-${foilCollectionId}`, at);
      connection.sqlite
        .prepare("INSERT INTO collection_snapshot_lots (snapshot_id, inventory_lot_id) VALUES (?, ?)")
        .run(foilSnapshotId, foilLotId);
    }
  } catch (error) {
    connection.close();
    throw closureError("Fixture setup failed", error, await closeArtifact("failed"));
  }

  // Production-shaped split access: reads hold a verified readonly connection;
  // the guarded writer reuses this writable connection with both pragmas on.
  const catalog = openDatabase(databasePath, { readonly: true, fileMustExist: true });
  Object.defineProperty(catalog, Symbol.for("mtg-tool.catalog-read-view"), { value: true });
  const binding = {
    version: 1 as const,
    storeId: randomUUID(),
    generationId: randomUUID(),
    dependencySetId: "c".repeat(64),
    activationSequence: "1",
    referenceEpoch: "2",
    gateRevision: "0",
    sourceSnapshotId: randomUUID(),
  };
  const lease = { ...binding, connection: catalog, retainedGenerationIds: [], release() {} };
  const app = await buildApp({
    catalogReadStore: { acquire: async () => lease },
    catalogWriteStore: {
      apply: async (_lease, plan) => connection.sqlite.transaction(() => plan.apply(connection)).immediate(),
    },
    catalogDatabasePath: false,
    imageCacheDirectory: false,
  });
  let shuttingDown = false;
  async function close(): Promise<void> {
    if (shuttingDown) return;
    shuttingDown = true;
    await app.close().catch(() => undefined);
    catalog.close();
    connection.close();
    // The harness owns the registered artifact and quarantines it after this
    // process releases every native handle. A direct config run keeps its own
    // scratch cleanup.
    if (!managed) await rm(directory, { recursive: true, force: true }).catch(() => undefined);
    process.exit(0);
  }

  // Read-only ownership probe. The harness matches this token before running
  // the spec and verifies the exact registered artifact before closure.
  app.get("/test-control/ownership", async () => ({
    pid: process.pid,
    fixtureDirectory: directory,
    owner,
    artifactId: artifactId ?? null,
    artifactProducer: PRODUCER,
    artifactBudgetBytes: BUDGET_BYTES,
    artifactOwnerTicket: OWNER_TICKET,
    port: PORT,
  }));
  app.post("/test-control/shutdown", async (_request, reply) => {
    await reply.send({ ok: true });
    setTimeout(() => void close(), 50);
  });

  await app.listen({ host: "127.0.0.1", port: PORT });
  console.log(`Registered-deck e2e fixture on http://127.0.0.1:${PORT}/ (${directory})`);
  process.once("SIGINT", () => void close());
  process.once("SIGTERM", () => void close());
}

await main();
