// apps/api/scripts/named-collection-acceptance-server.ts
//
// Authored production browser fixture server for the named-collection HTTP/UI
// acceptance suite. It stands up the REAL production application stores from
// packages/data/scripts/named-collection-api-fixture.ts (verified back up,
// conversion, composition bootstrap, destination-only named upgrade, real
// readers and the real guarded writer) and injects them into buildApp exactly
// as the authored API test does. No route mocking, no synthetic lease, no
// implicit selected-store upgrade, and no private data are used.
//
// Loopback-only and opt-in: the harness must supply MTG_NAMED_ACCEPTANCE_OWNER
// so an unrelated listener cannot impersonate this fixture.
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, rename } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  type CatalogReadStore,
  type CatalogWriteStore,
  listNamedCollectionOverview,
} from "@mtg-tool/data";
import { type FastifyInstance } from "fastify";
import {
  createNamedCollectionFixture,
  type NamedCollectionFixture,
} from "../../../packages/data/scripts/named-collection-api-fixture.js";
import { buildApp } from "../src/app.js";

const execFileAsync = promisify(execFile);
const projectRoot = fileURLToPath(new URL("../../..", import.meta.url));
const lifecycleHelper = join(projectRoot, "scripts", "browser-fixture-lifecycle.mjs");
const HOST = "127.0.0.1";
const PORT = Number(process.env.MTG_NAMED_ACCEPTANCE_PORT ?? "4313");
if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65535 || PORT === 4310 || PORT === 4311) {
  throw new Error("Invalid named acceptance port; refusing live ports 4310/4311");
}
const AUTHORED_ENGLISH_PRINTING = "20000000-0000-4000-8000-000000000002";
const OWNER_TICKET = "IA96";
const NAMED_PRODUCER = "apps/api/scripts/named-collection-acceptance-server.ts";
const diagnosticsEnabled = process.env.MTG_NAMED_ACCEPTANCE_DIAGNOSTICS === "1";
let diagnosticSequence = 0;

function diagnostic(event: string, detail: Record<string, unknown> = {}): void {
  if (!diagnosticsEnabled) return;
  process.stdout.write(
    `[named-diagnostic] ${JSON.stringify({
      sequence: ++diagnosticSequence,
      elapsedMs: Math.round(performance.now()),
      event,
      ...detail,
    })}\n`,
  );
}

const owner = process.env.MTG_NAMED_ACCEPTANCE_OWNER?.trim() ?? "";
if (!owner) {
  process.stderr.write(
    "MTG_NAMED_ACCEPTANCE_OWNER is required: the harness must name the fixture it started so ownership can be verified.\n",
  );
  process.exit(2);
}

async function lifecycle(command: string, args: string[]): Promise<Record<string, unknown>> {
  const { stdout } = await execFileAsync(process.execPath, [lifecycleHelper, command, ...args], {
    cwd: projectRoot,
    windowsHide: true,
    maxBuffer: 2 * 1024 * 1024,
    timeout: 120_000,
  });
  return JSON.parse(stdout) as Record<string, unknown>;
}

const budgetBytes = 32 * 1024 ** 2;
let artifactId: string | undefined;
let artifactRoot: string | undefined;
let fixture: NamedCollectionFixture | undefined;
let app: FastifyInstance | undefined;
let shuttingDown = false;
let releaseImages: () => void = () => {};

async function closeOwnedArtifact(status: "passed" | "failed" | "cancelled"): Promise<void> {
  if (!artifactId || !artifactRoot) return;
  try {
    const result = await lifecycle("close", [
      "--path",
      artifactRoot,
      "--id",
      artifactId,
      "--producer",
      NAMED_PRODUCER,
      "--budget-bytes",
      String(budgetBytes),
      "--status",
      status,
    ]);
    if (result.ok) process.stdout.write(`Browser fixture disposition: ${JSON.stringify(result)}\n`);
    else process.stderr.write(`Browser fixture retained: ${JSON.stringify(result)}\n`);
  } catch (error) {
    process.stderr.write(
      `Browser fixture closure failed; retained at ${artifactRoot}: ${error instanceof Error ? error.message : String(error)}\n`,
    );
  }
}

async function shutdown(): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  releaseImages();
  // The harness owns the terminal test status and closes the registered
  // fixture after this process exits. Here we only release every live lease,
  // native handle and cache so the managed move can succeed.
  await app?.close().catch(() => undefined);
  try {
    // The fixture interface exposes stores.close(), not fixture.close(); this
    // releases maintenance, writer and reader native/cache owners without
    // disposing or deleting the authored root.
    fixture?.stores.close();
  } catch {
    // The factory's failure path may already have closed a partially built store.
  }
}

try {
  const built = await createNamedCollectionFixture({
    wishlistLists: true,
    onCreated: async (root) => {
      artifactRoot = root;
      // Register the exact fresh mkdtemp root before the factory writes any
      // byte. The shared factory itself is unchanged.
      const begun = await lifecycle("adopt", [
        "--path",
        root,
        "--producer",
        NAMED_PRODUCER,
        "--budget-bytes",
        String(budgetBytes),
      ]);
      artifactId = String(begun.id);
    },
  });
  fixture = built;
  const mode = "named-v1";
  const imageCacheDirectory = join(built.root, "authored-image-cache");
  const pixel = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aVZkAAAAASUVORK5CYII=",
    "base64",
  );
  let holdImages = false;
  let activeImageFetches = 0;
  const imageWaiters = new Set<() => void>();
  releaseImages = () => {
    holdImages = false;
    for (const release of [...imageWaiters]) release();
  };
  const imageFetcher: typeof fetch = async (_input, init) => {
    activeImageFetches += 1;
    try {
      if (holdImages) {
        await new Promise<void>((done, reject) => {
          const signal = init?.signal;
          const release = () => {
            imageWaiters.delete(release);
            signal?.removeEventListener("abort", abort);
            done();
          };
          const abort = () => {
            imageWaiters.delete(release);
            signal?.removeEventListener("abort", abort);
            reject(new DOMException("Authored image request aborted", "AbortError"));
          };
          if (signal?.aborted) return abort();
          imageWaiters.add(release);
          signal?.addEventListener("abort", abort, { once: true });
        });
      }
      return new Response(pixel, { status: 200, headers: { "content-type": "image/png" } });
    } finally {
      activeImageFetches -= 1;
    }
  };
  const diagnosticReader: CatalogReadStore = diagnosticsEnabled
    ? {
        async acquire() {
          const operation = ++diagnosticSequence;
          diagnostic("reader-acquire-start", { operation });
          try {
            const lease = await built.stores.reader.acquire();
            diagnostic("reader-acquire-end", { operation });
            const release = lease.release.bind(lease);
            let released = false;
            lease.release = () => {
              if (released) return;
              released = true;
              diagnostic("reader-release", { operation });
              release();
            };
            return lease;
          } catch (error) {
            diagnostic("reader-acquire-error", {
              operation,
              error: error instanceof Error ? error.name : "unknown",
            });
            throw error;
          }
        },
      }
    : built.stores.reader;
  const diagnosticWriter: CatalogWriteStore = diagnosticsEnabled
    ? {
        async apply(lease, plan) {
          const operation = ++diagnosticSequence;
          diagnostic("writer-apply-start", { operation });
          try {
            const result = await built.stores.writer.apply(lease, plan);
            diagnostic("writer-apply-end", { operation });
            return result;
          } catch (error) {
            diagnostic("writer-apply-error", {
              operation,
              error: error instanceof Error ? error.name : "unknown",
            });
            throw error;
          }
        },
      }
    : built.stores.writer;
  app = await buildApp({
    catalogReadStore: diagnosticReader,
    catalogWriteStore: diagnosticWriter,
    catalogMaintenanceStore: built.stores.runtimeMaintenance,
    backupDirectory: join(built.root, "authored-backups"),
    catalogDatabasePath: false,
    imageCacheDirectory,
    imageFetcher,
    serveWeb: true,
  });
  const runningApp = app;
  if (diagnosticsEnabled) {
    runningApp.server.on("request", (request, response) => {
      const path = request.url?.split("?", 1)[0] ?? "";
      if (
        path !== "/api/collection/named/import/preview" &&
        path !== "/api/collection/named/import/apply" &&
        path !== "/api/collection/named/collections"
      )
        return;
      const operation = ++diagnosticSequence;
      diagnostic("request-arrived", { operation, method: request.method, path });
      response.once("finish", () =>
        diagnostic("response-finish", { operation, method: request.method, path, statusCode: response.statusCode }),
      );
      response.once("close", () =>
        diagnostic("response-close", { operation, method: request.method, path, statusCode: response.statusCode }),
      );
    });
  }

  async function fixturePayload(): Promise<PublicNamedFixturePayload> {
    const overview = await built.withLease((lease) => listNamedCollectionOverview(lease.connection));
    if (overview.state !== "available") throw new Error("Authored named-collection overview is unavailable");
    const byDisplayName = (displayName: string) => {
      const match = overview.collections.find((collection) => collection.displayName === displayName);
      if (!match) throw new Error(`Authored overview is missing the ${displayName} collection`);
      return match.collectionId;
    };
    return {
      owner,
      mode,
      ids: {
        alpha: byDisplayName("Alpha"),
        bravo: byDisplayName("Bravo"),
        manual: built.ids.manualId,
        main: byDisplayName("Main collection"),
      },
      displayNames: { alpha: "Alpha", bravo: "Bravo", manual: "Manual", main: "Main collection" },
      printingId: built.printingId,
      englishPrintingId: AUTHORED_ENGLISH_PRINTING,
      finish: built.finish,
      cardName: "Fixture Dawn // Fixture Dusk",
      setCode: "tst",
      csvFive: `scryfall_id,quantity,finish\n${built.printingId},5,foil\n`,
      csvTwo: `scryfall_id,quantity,finish\n${built.printingId},2,foil\n`,
      csvEnglish: `scryfall_id,quantity,finish\n${AUTHORED_ENGLISH_PRINTING},3,nonfoil\n`,
      csvCorrection: built.csvCorrection,
      correctionsForWarning: built.correctionsForWarning,
    };
  }

  // Read-only identity/ownership probe. The harness matches `owner` to the value
  // it generated, confirms `fixtureDirectory` lives under the authored parent,
  // and verifies the exact registered artifact before it considers any closure.
  runningApp.get("/test-control/ownership", async () => ({
    pid: process.pid,
    fixtureDirectory: built.root,
    owner,
    artifactId: artifactId ?? null,
    artifactProducer: NAMED_PRODUCER,
    artifactBudgetBytes: budgetBytes,
    artifactOwnerTicket: OWNER_TICKET,
    port: PORT,
    mode,
  }));

  // Read-only authored public fixture data. It exposes public collection UUIDs,
  // public printing/set metadata and the authored CSV strings only; no source
  // namespaces, credentials or private rows are included.
  runningApp.get("/test-control/fixture", async () => await fixturePayload());

  // Only this authored fixture's cache is reset; production stores are never used.
  // Hold only provider transport bytes, preserving the real resolver/job/lease.
  runningApp.post("/test-control/images/hold", async (_request, reply) => {
    if (activeImageFetches || holdImages) return reply.code(409).send({ error: "Authored image transport is busy" });
    const ownedRoot = resolve(built.root) + sep;
    const cachePath = resolve(imageCacheDirectory);
    if (!cachePath.startsWith(ownedRoot) || cachePath !== resolve(built.root, "authored-image-cache"))
      throw new Error("Cache reset is outside the owned fixture");
    holdImages = true;
    try {
      // Preserve the old cache as a same-volume sibling instead of deleting it;
      // the whole authored root is quarantined after the run.
      await rename(cachePath, join(built.root, `authored-image-cache.reset-${randomUUID()}`));
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code !== "ENOENT") {
        releaseImages();
        throw cause;
      }
    }
    return { holding: true };
  });
  runningApp.post("/test-control/images/release", async () => {
    releaseImages();
    return { holding: false };
  });
  runningApp.get("/test-control/images/status", async () => ({ holding: holdImages, pending: imageWaiters.size }));

  runningApp.post("/test-control/shutdown", async (_request, reply) => {
    void delay(50)
      .then(() => shutdown())
      .then(() => process.exit(0));
    return reply.send({ ok: true });
  });

  await mkdir(join(projectRoot, ".local"), { recursive: true });
  await runningApp.listen({ host: HOST, port: PORT });
  console.log(
    `Named-collection acceptance app: http://${HOST}:${PORT}/ — authored fixture: ${built.root} (${owner}, ${artifactId ?? "unregistered"})`,
  );

  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => void shutdown().then(() => process.exit(0)));
  }
} catch (error) {
  process.stderr.write(`${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`);
  await app?.close().catch(() => undefined);
  try {
    fixture?.stores.close();
  } catch {
    // The factory's failure path owns a partially built store.
  }
  await closeOwnedArtifact("failed");
  process.exitCode = 1;
}

export interface PublicNamedFixturePayload {
  readonly owner: string;
  readonly mode: "named-v1";
  readonly ids: {
    readonly alpha: string;
    readonly bravo: string;
    readonly manual: string;
    readonly main: string;
  };
  readonly displayNames: {
    readonly alpha: string;
    readonly bravo: string;
    readonly manual: string;
    readonly main: string;
  };
  readonly printingId: string;
  readonly englishPrintingId: string;
  readonly finish: string;
  readonly cardName: string;
  readonly setCode: string;
  readonly csvFive: string;
  readonly csvTwo: string;
  readonly csvEnglish: string;
  readonly csvCorrection: string;
  readonly correctionsForWarning: ReadonlyArray<{ rowNumber: number; printingId: string }>;
}
