import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { gzipSync } from "node:zlib";
import { stageScryfallCatalog } from "@mtg-tool/data";
import { buildApp } from "../src/app.js";

const execFileAsync = promisify(execFile);
const root = fileURLToPath(new URL("../../..", import.meta.url));
const lifecycleHelper = join(root, "scripts", "browser-fixture-lifecycle.mjs");
let activeApp: Awaited<ReturnType<typeof buildApp>> | undefined;
let fatalStarted = false;
const OWNER_TICKET = "IA96";
const LEGACY_PRODUCER = "apps/api/scripts/acceptance-server.ts";
const PORT = Number(process.env.MTG_ACCEPTANCE_PORT ?? "4312");
if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65535 || PORT === 4310 || PORT === 4311) {
  throw new Error("Invalid isolated acceptance port; refusing live ports 4310/4311");
}
const BUDGET_BYTES = 32 * 1024 ** 2;

async function lifecycle(command: string, args: string[]): Promise<Record<string, unknown>> {
  const { stdout } = await execFileAsync(process.execPath, [lifecycleHelper, command, ...args], {
    cwd: root,
    windowsHide: true,
    maxBuffer: 2 * 1024 * 1024,
    timeout: 120_000,
  });
  return JSON.parse(stdout) as Record<string, unknown>;
}

await mkdir(join(root, ".local"), { recursive: true });

// The harness reserves the exact fresh root and passes its registry id so the
// server writes only into an already trackable directory. The standalone
// mkdtemp fallback registers its own fresh root before any fixture byte.
const configuredDirectory = process.env.MTG_ACCEPTANCE_DIR?.trim();
const configuredArtifactId = process.env.MTG_ACCEPTANCE_ARTIFACT_ID?.trim();
const configuredProducer = process.env.MTG_ACCEPTANCE_ARTIFACT_PRODUCER?.trim();
const ownerToken = process.env.MTG_ACCEPTANCE_OWNER?.trim();
let directory: string;
let artifactId: string | undefined;
let artifactProducer: string;
let standalone = false;

if (configuredDirectory) {
  if (!configuredArtifactId || !configuredProducer || !ownerToken) {
    throw new Error(
      "Harness-supplied MTG_ACCEPTANCE_DIR requires MTG_ACCEPTANCE_ARTIFACT_ID, MTG_ACCEPTANCE_ARTIFACT_PRODUCER and MTG_ACCEPTANCE_OWNER.",
    );
  }
  const verified = await lifecycle("verify", [
    "--path",
    configuredDirectory,
    "--id",
    configuredArtifactId,
    "--producer",
    configuredProducer,
    "--budget-bytes",
    String(BUDGET_BYTES),
  ]);
  directory = String(verified.path);
  artifactId = String(verified.id);
  artifactProducer = configuredProducer;
} else {
  const fixtureParent = join(root, ".local", "managed-artifacts");
  await mkdir(fixtureParent, { recursive: true });
  directory = await mkdtemp(join(fixtureParent, "browser-standalone-"));
  const adopted = await lifecycle("adopt", [
    "--path",
    directory,
    "--producer",
    LEGACY_PRODUCER,
    "--budget-bytes",
    String(BUDGET_BYTES),
  ]);
  artifactId = String(adopted.id);
  artifactProducer = LEGACY_PRODUCER;
  standalone = true;
}
process.on("uncaughtException", (error) => void fatal(error));
process.on("unhandledRejection", (error) => void fatal(error));

// The extended fixture adds deterministic single-faced "Fixture Art NN" cards so
// the presentation dialog can exceed two artwork grid rows at every viewport.
// Island owns two paper printings, so the Add-card search proves one row per
// name and the newest printing choice without changing the committed fixture.
// A second authored set supplies source-backed Commander-eligible cards.
const islandPrintings = [
  {
    object: "card",
    id: "50000000-0000-4000-8000-000000000002",
    oracle_id: "50000000-0000-4000-8000-000000000001",
    name: "Island",
    layout: "normal",
    color_identity: ["U"],
    type_line: "Basic Land — Island",
    oracle_text: "({T}: Add {U}.)",
    colors: [],
    set: "is1",
    set_name: "Island Fixture Set One",
    collector_number: "I01",
    lang: "en",
    released_at: "2020-01-01",
    rarity: "common",
    finishes: ["nonfoil"],
    games: ["paper"],
    image_uris: {
      small: "https://cards.scryfall.io/small/front/5/0/50000000-0000-4000-8000-000000000002.jpg",
      normal: "https://cards.scryfall.io/normal/front/5/0/50000000-0000-4000-8000-000000000002.jpg",
    },
  },
  {
    object: "card",
    id: "50000000-0000-4000-8000-000000000003",
    oracle_id: "50000000-0000-4000-8000-000000000001",
    name: "Island",
    layout: "normal",
    color_identity: ["U"],
    type_line: "Basic Land — Island",
    oracle_text: "({T}: Add {U}.)",
    colors: [],
    set: "is2",
    set_name: "Island Fixture Set Two",
    collector_number: "I02",
    lang: "en",
    released_at: "2026-06-01",
    rarity: "common",
    finishes: ["nonfoil"],
    games: ["paper"],
    image_uris: {
      small: "https://cards.scryfall.io/small/front/5/0/50000000-0000-4000-8000-000000000003.jpg",
      normal: "https://cards.scryfall.io/normal/front/5/0/50000000-0000-4000-8000-000000000003.jpg",
    },
  },
];
// A printing whose printed (flavor) name differs from its Oracle name, so the
// Cards and Add-card searches prove the alternate name is found and shown (#1573).
const flavorNamePrinting = {
  object: "card",
  id: "50000000-0000-4000-8000-000000001926",
  oracle_id: "50000000-0000-4000-8000-0000000000a1",
  name: "Skrelv, Defector Mite",
  flavor_name: "Plankton, Tiny Tyrant",
  layout: "normal",
  color_identity: ["W"],
  type_line: "Legendary Artifact Creature — Phyrexian Mite",
  oracle_text: "Toxic 1",
  colors: ["W"],
  set: "sld",
  set_name: "Secret Lair Drop",
  collector_number: "1926",
  lang: "en",
  released_at: "2026-06-01",
  rarity: "rare",
  finishes: ["nonfoil"],
  games: ["paper"],
  image_uris: {
    small: "https://cards.scryfall.io/small/front/5/0/50000000-0000-4000-8000-000000001926.jpg",
    normal: "https://cards.scryfall.io/normal/front/5/0/50000000-0000-4000-8000-000000001926.jpg",
  },
};
const fixtureJsonl = [
  (await readFile(join(root, "data/fixtures/scryfall-bulk/all-cards-art.jsonl"), "utf8")).trimEnd(),
  ...islandPrintings.map((card) => JSON.stringify(card)),
  JSON.stringify(flavorNamePrinting),
  (await readFile(join(root, "tests/e2e/fixtures/commander-menu-cards.jsonl"), "utf8")).trimEnd(),
  (await readFile(join(root, "tests/e2e/fixtures/digital-version-cards.jsonl"), "utf8")).trimEnd(),
].join("\n");
const compressed = gzipSync(`${fixtureJsonl}\n`);
const compressedPath = join(directory, "fixture.jsonl.gz");
await writeFile(compressedPath, compressed, { flag: "wx" });
const databasePath = join(directory, "fixture.sqlite");
await stageScryfallCatalog({
  compressedFilePath: compressedPath,
  compressedSha256: createHash("sha256").update(compressed).digest("hex"),
  stagingDatabasePath: databasePath,
  bulkItem: { id: "40000000-0000-4000-8000-000000000001", type: "all_cards", name: "Offline acceptance fixture", updated_at: "2026-09-12T12:00:00Z", jsonl_download_uri: "https://fixture.invalid/unused", compressed_size: compressed.length },
});
// This isolated catalog supplies local schematic placeholders; no real card images are requested.
const { openDatabase } = await import("@mtg-tool/data");
const fixture = openDatabase(databasePath);
fixture.sqlite.exec("UPDATE source_snapshots SET status = 'active'");
fixture.sqlite.exec("UPDATE printing_images SET small_uri = '/test-assets/card.svg', normal_uri = '/test-assets/card.svg' WHERE small_uri_state = 'known'");
// One deck-art fixture has a normal scan but no small scan. The deck image grid
// must request the size the exact face actually has.
fixture.sqlite.exec("UPDATE printing_images SET small_uri = NULL, small_uri_state = 'unknown', small_uri_reason = 'fixture-missing' WHERE printing_id = '30000000-0000-4000-8000-000000000010'");
fixture.sqlite.exec("UPDATE printing_images SET small_uri = NULL, small_uri_state = 'unknown', small_uri_reason = 'fixture-missing', normal_uri = NULL, normal_uri_state = 'unknown', normal_uri_reason = 'fixture-missing' WHERE printing_id = '20000000-0000-4000-8000-000000000002'");
// Simulate a legacy pre-v7 printing for the English dual-faced card: it keeps its
// Oracle face facts but has no printing_face_facts rows, so its printed/flavor
// facts and printing source surface as unresolved rather than known.
fixture.sqlite.exec("DELETE FROM printing_face_facts WHERE printing_id = '20000000-0000-4000-8000-000000000002'");
fixture.close();
const imageCacheDirectory = join(directory, "media");
const app = await buildApp({
  catalogDatabasePath: databasePath,
  imageCacheDirectory,
  refreshRunner: async ({ signal, onProgress }) => {
    // A scripted, clearly offline phase sequence. It lets browser checks observe
    // real phase rendering, a real byte counter with a real total, a record count
    // without one, and cancellation through the actual refresh state machine. The
    // numbers are measurements of this isolated fixture, not provider data, and no
    // network request is made; the fixture catalog is never replaced.
    const startedAt = new Date().toISOString();
    const publish = (
      phase: "discovering" | "downloading" | "staging" | "validating" | "activating",
      counter?: { completed: number; total?: number; unit: "bytes" | "records" },
    ) => {
      onProgress?.({
        phase,
        phaseStartedAt: startedAt,
        lastProgressAt: new Date().toISOString(),
        ...(counter ? { counter } : {}),
      });
    };
    const totalBytes = 12 * 1024 * 1024;
    publish("discovering");
    await setTimeout(500, undefined, { signal });
    for (let step = 0; step <= 4; step += 1) {
      publish("downloading", { completed: Math.round((totalBytes * step) / 4), total: totalBytes, unit: "bytes" });
      await setTimeout(500, undefined, { signal });
    }
    for (const records of [120, 900]) {
      publish("staging", { completed: records, unit: "records" });
      await setTimeout(500, undefined, { signal });
    }
    publish("validating");
    await setTimeout(500, undefined, { signal });
    publish("activating");
    await setTimeout(500, undefined, { signal });
    throw new Error("Offline acceptance fixture: provider unavailable");
  },
});
activeApp = app;
let shuttingDown = false;
async function closeOwnedArtifact(
  status: "passed" | "failed" | "cancelled",
): Promise<Record<string, unknown> | undefined> {
  if (!artifactId) return undefined;
  try {
    const result = await lifecycle("close", [
      "--path",
      directory,
      "--id",
      artifactId,
      "--producer",
      artifactProducer,
      "--budget-bytes",
      String(BUDGET_BYTES),
      "--status",
      status,
    ]);
    if (result.ok) process.stdout.write(`Browser fixture disposition: ${JSON.stringify(result)}\n`);
    else process.stderr.write(`Browser fixture retained: ${JSON.stringify(result)}\n`);
    return result;
  } catch (error) {
    process.stderr.write(
      `Browser fixture closure failed; retained at ${directory}: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    return undefined;
  }
}
const shutdown = async (status: "passed" | "failed" | "cancelled" = "cancelled") => {
  if (shuttingDown) return;
  shuttingDown = true;
  await activeApp?.close();
  // A configured harness root is closed by that owner after the child exits so
  // the Playwright result can set its exact terminal status.
  if (standalone) await closeOwnedArtifact(status);
};
async function fatal(error: unknown): Promise<void> {
  if (fatalStarted) return;
  fatalStarted = true;
  process.stderr.write(`${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`);
  await activeApp?.close().catch(() => undefined);
  if (standalone) await closeOwnedArtifact("failed");
  process.exit(1);
}
app.get("/test-assets/card.svg", async (_request, reply) => reply.type("image/svg+xml").send(
  '<svg xmlns="http://www.w3.org/2000/svg" width="300" height="420" viewBox="0 0 300 420"><rect width="300" height="420" rx="12" fill="#244236"/><rect x="18" y="18" width="264" height="384" rx="6" fill="none" stroke="#bf995c"/><text x="150" y="190" text-anchor="middle" fill="white" font-size="20">Synthetic card</text><text x="150" y="225" text-anchor="middle" fill="white" font-size="14">Offline acceptance only</text></svg>',
));
app.get("/test-control/ownership", async () => ({
  pid: process.pid,
  fixtureDirectory: directory,
  imageCacheDirectory,
  owner: ownerToken ?? null,
  artifactId: artifactId ?? null,
  artifactProducer,
  artifactBudgetBytes: BUDGET_BYTES,
  artifactOwnerTicket: OWNER_TICKET,
}));
app.post("/test-control/reset-main-collection", async () => {
  const db = openDatabase(databasePath);
  try {
    const source = db.sqlite
      .prepare("SELECT source_kind FROM collection_sources WHERE namespace='primary-collection'")
      .get() as { source_kind: "import" | "manual" } | undefined;
    if (!source) return { state: "empty" };
    const head = db.sqlite
      .prepare("SELECT active_snapshot_id FROM collection_source_heads WHERE source_namespace='primary-collection'")
      .pluck()
      .get() as string | undefined;
    const snapshotId = randomUUID();
    db.sqlite
      .transaction(() => {
        db.sqlite
          .prepare(`
          INSERT INTO collection_snapshots (id, source_namespace, previous_snapshot_id, import_batch_id, operation, created_at)
          VALUES (?, 'primary-collection', ?, NULL, 'manual-edit', ?)
        `)
          .run(snapshotId, head ?? null, new Date().toISOString());
        if (head) {
          db.sqlite
            .prepare("UPDATE collection_source_heads SET active_snapshot_id=? WHERE source_namespace='primary-collection'")
            .run(snapshotId);
        } else {
          db.sqlite
            .prepare("INSERT INTO collection_source_heads (source_namespace, active_snapshot_id) VALUES ('primary-collection', ?)")
            .run(snapshotId);
        }
      })
      .immediate();
  } finally {
    db.close();
  }
  return { state: "reset" };
});
app.post("/test-control/shutdown", async (_request, reply) => {
  void setTimeout(50).then(() => shutdown()).then(() => process.exit(0));
  return reply.send({ ok: true });
});
await app.listen({ host: "127.0.0.1", port: PORT });
console.log(`Offline acceptance app: http://127.0.0.1:${PORT}/ — isolated data: ${directory}`);
for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => void shutdown().then(() => process.exit(0)));
