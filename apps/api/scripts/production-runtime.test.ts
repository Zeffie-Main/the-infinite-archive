// apps/api/scripts/production-runtime.test.ts
//
// Native integration proof for the ACTUAL reviewed source CLI
// `apps/api/scripts/catalog-production-server.ts`, launched directly with
// `process.execPath --import tsx` and desktop ownership over process IPC
// (UUID MTG_RUNTIME_OWNER). SQLITE_USE_URI must be set before the native driver
// initializes, so the vitest entry runs this file again as a URI-enabled child
// (the established repository convention) and the child owns the real work.
// It uses the generated synthetic authored production fixture under the ignored
// `.local` parent only; no private `.local` inputs, no bundled or fake runtime
// server, no providers, and no port in the owned 4310-4314 range.
import assert from "node:assert/strict";
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { connect, createServer as createTcpServer } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { NamedCollectionFixture } from "../../../packages/data/scripts/named-collection-api-fixture.js";

const NATIVE = process.platform === "win32" && process.arch === "x64";
const CHILD_FLAG = "--authored-production-runtime-child";
const SERVER_ENTRY = fileURLToPath(new URL("./catalog-production-server.ts", import.meta.url));
const REPORT_FORMAT = "archive-owned-runtime-v1";
const CONTROL_FORMAT = "archive-owned-runtime-control-v1";
const OWNED_PORTS = new Set([4310, 4311, 4312, 4313, 4314]);
const MAX_LOG_BYTES = 20_000;
let activeScenario = "fixture initialization";

interface RuntimeReport {
  readonly format: string;
  readonly owner: string;
  readonly status: string;
  readonly port: number;
  readonly elapsedMs: number;
  readonly runtime?: {
    readonly executable: string;
    readonly node: string;
    readonly abi: string;
    readonly cwd: string;
  };
}

interface RuntimeProcess {
  readonly child: ChildProcess;
  readonly messages: RuntimeReport[];
  readonly exit: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  waitForReport(test: (report: RuntimeReport) => boolean, label: string, timeoutMs?: number): Promise<RuntimeReport>;
  send(message: unknown): void;
  logTail(): string;
}

/** Launches the real source CLI as an owned IPC child; logs are bounded and only surfaced on failure. */
function startRuntime(options: {
  owner: string;
  port: number;
  checkpoint: string;
  pin: string;
  backupDirectory: string;
  mediaDirectory: string;
  /** The non-watch selected launch reports the completed build; the default stays quiet. */
  selectedProduction?: boolean;
  /** The installed selection that names this checkpoint. */
  selection?: string;
}): RuntimeProcess {
  const child = spawn(
    process.execPath,
    [
      "--import",
      "tsx",
      SERVER_ENTRY,
      options.checkpoint,
      options.pin,
      options.backupDirectory,
      options.mediaDirectory,
      String(options.port),
      "-",
      "-",
    ],
    {
      env: {
        ...process.env,
        SQLITE_USE_URI: "1",
        MTG_RUNTIME_OWNER: options.owner,
        MTG_TOOL_SELECTED_PRODUCTION: options.selectedProduction ? "1" : "0",
        ...(options.selection ? { MTG_TOOL_APPLICATION_SELECTION: options.selection } : {}),
      },
      stdio: ["ignore", "pipe", "pipe", "ipc"],
      windowsHide: true,
    },
  );
  let log = "";
  const append = (chunk: Buffer) => {
    log = (log + chunk.toString()).slice(-MAX_LOG_BYTES);
  };
  child.stdout?.on("data", append);
  child.stderr?.on("data", append);
  const messages: RuntimeReport[] = [];
  interface Waiter {
    readonly label: string;
    readonly test: (report: RuntimeReport) => boolean;
    readonly settle: (report: RuntimeReport) => void;
    readonly fail: (error: Error) => void;
    readonly timer: ReturnType<typeof setTimeout>;
  }
  const pending = new Set<Waiter>();
  const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
    child.once("error", (error) => reject(new Error(`Runtime failed to spawn: ${error.message}`)));
    // Native ownership ends at process exit. On this Windows/Node build the
    // aggregate close event is not emitted after an explicit parent disconnect.
    child.once("exit", (code, signal) => {
      for (const waiter of pending) {
        clearTimeout(waiter.timer);
        waiter.fail(
          new Error(
            `Runtime exited (code ${code}, signal ${signal}) before ${waiter.label}; reports: ${messages
              .map((message) => message.status)
              .join(", ")}\n${log.slice(-4000)}`,
          ),
        );
      }
      pending.clear();
      resolve({ code, signal });
    });
  });
  void exit.catch(() => undefined);
  child.on("message", (raw: unknown) => {
    if (typeof raw !== "object" || raw === null) return;
    const report = raw as Partial<RuntimeReport>;
    if (report.format !== REPORT_FORMAT || typeof report.status !== "string") return;
    const accepted = report as RuntimeReport;
    messages.push(accepted);
    for (const waiter of [...pending]) {
      if (waiter.test(accepted)) {
        clearTimeout(waiter.timer);
        pending.delete(waiter);
        waiter.settle(accepted);
      }
    }
  });
  return {
    child,
    messages,
    exit,
    waitForReport(test, label, timeoutMs = 90_000) {
      const found = messages.find(test);
      if (found) return Promise.resolve(found);
      return new Promise<RuntimeReport>((settle, fail) => {
        const waiter: Waiter = {
          label,
          test,
          settle,
          fail,
          timer: setTimeout(() => {
            pending.delete(waiter);
            fail(
              new Error(
                `Timed out waiting for ${label}; reports: ${messages
                  .map((message) => message.status)
                  .join(", ")}\n${log.slice(-4000)}`,
              ),
            );
          }, timeoutMs),
        };
        pending.add(waiter);
      });
    },
    send(message) {
      assert(child.connected, "Runtime IPC channel is closed");
      child.send(message as object);
    },
    logTail() {
      return log.slice(-4000);
    },
  };
}

/** Reserves an ephemeral loopback port, refusing the owned 4310-4314 launch range. */
async function ephemeralPort(): Promise<number> {
  const reservation = createTcpServer();
  try {
    await new Promise<void>((resolve, reject) => {
      reservation.once("error", reject);
      reservation.listen(0, "127.0.0.1", resolve);
    });
    const address = reservation.address();
    assert(address && typeof address === "object", "Ephemeral reservation must bind an address");
    assert(!OWNED_PORTS.has(address.port), `Refusing to reuse an owned launch port: ${address.port}`);
    return address.port;
  } finally {
    await new Promise<void>((resolve) => reservation.close(() => resolve()));
  }
}

async function sha256File(path: string): Promise<string> {
  return createHash("sha256").update(await readFile(path)).digest("hex");
}

/** Bounded liveness window: a wrongly accepted control message would close immediately. */
async function expectStillServing(base: string, runtime: RuntimeProcess): Promise<void> {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    assert.equal(runtime.child.exitCode, null, `Runtime exited after a refused control message\n${runtime.logTail()}`);
    const response = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(3000) });
    assert.equal(response.status, 200);
    await response.arrayBuffer();
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function runChild(): Promise<Record<string, boolean>> {
  const { createNamedCollectionFixture, namedCollectionFixtureSnapshotOf } = await import(
    "../../../packages/data/scripts/named-collection-api-fixture.js"
  );
  const fixture: NamedCollectionFixture = await createNamedCollectionFixture({
    commanderFacts: true,
  });
  const results: Record<string, boolean> = { privateInputUsed: false };
  const live = new Set<RuntimeProcess>();
  const checkpoint = fixture.paths.namedCheckpoint;
  const pin = fixture.pins.namedCheckpoint;
  const baseline = await fixture.takeSnapshot();
  const componentHashes = await fixture.componentHashes();
  // Release native handles before any separate process opens the same stores.
  fixture.stores.close();
  const launch = (owner: string, port: number, overridePin = pin, selectedProduction = false): RuntimeProcess => {
    const runtime = startRuntime({
      owner,
      port,
      checkpoint,
      pin: overridePin,
      backupDirectory: join(fixture.root, "runtime-backups"),
      mediaDirectory: join(fixture.root, "runtime-media"),
      selectedProduction,
    });
    live.add(runtime);
    return runtime;
  };
  const terminal = async (runtime: RuntimeProcess): Promise<void> => {
    if (runtime.child.exitCode === null && runtime.child.signalCode === null) runtime.child.kill();
    await runtime.exit.catch(() => undefined);
    live.delete(runtime);
  };
  const step = async (name: string, work: () => Promise<void>): Promise<void> => {
    activeScenario = name;
    try {
      await work();
      results[name] = true;
    } catch (error) {
      throw new Error(`Scenario failed: ${name}\n${error instanceof Error ? error.stack : String(error)}`);
    }
  };
  try {
    await step("readyHealthSearch", async () => {
      const port = await ephemeralPort();
      const owner = randomUUID();
      const runtime = launch(owner, port, pin, true);
      try {
        const ready = await runtime.waitForReport((report) => report.status === "ready", "ready report");
        assert.equal(ready.owner, owner, "Ready report must be owner-bound");
        assert.equal(ready.port, port, "Ready report must be port-bound");
        assert.equal(ready.format, REPORT_FORMAT);
        assert.equal(ready.runtime?.executable, process.execPath, "Source CLI must run under process.execPath");
        results.sourceCliDirect = true;
        assert.deepEqual(
          runtime.messages.map((message) => message.status).slice(0, 4),
          ["opening", "building", "listening", "ready"],
          "Real lifecycle must report every stage once before readiness",
        );

        const base = `http://127.0.0.1:${port}`;
        const health = await fetch(`${base}/api/health`);
        assert.equal(health.status, 200);
        assert.equal(health.headers.get("cache-control"), "no-store");
        const healthBody = (await health.json()) as {
          status: string;
          catalogAvailability: string;
          writeToken: string;
        };
        assert.equal(healthBody.status, "ok");
        assert.equal(healthBody.catalogAvailability, "healthy");
        assert.equal(typeof healthBody.writeToken, "string");

        const search = await fetch(`${base}/api/cards/search?q=Fixture`);
        assert.equal(search.status, 200);
        assert.equal(search.headers.get("cache-control"), "no-store");
        const searchBody = (await search.json()) as { matches: unknown[] };
        assert(searchBody.matches.length > 0, "Actual local search must return authored cards");

        // The real selected production CLI serves the presentation-only read on
        // this authored synthetic fixture; it exposes no path or revision and
        // never touches the fixture's stores.
        const buildStatus = await fetch(`${base}/api/build-status`);
        assert.equal(buildStatus.status, 200);
        assert.equal(buildStatus.headers.get("cache-control"), "no-store");
        const buildBody = (await buildStatus.json()) as { state: string };
        assert.deepEqual(Object.keys(buildBody), ["state"]);
        assert.ok(
          ["current", "build-and-restart-pending", "restart-pending"].includes(buildBody.state),
          `Unexpected build state ${buildBody.state}`,
        );
      } finally {
        await terminal(runtime);
      }
    });

    await step("refusedForeignOwnerAndFormat", async () => {
      const port = await ephemeralPort();
      const owner = randomUUID();
      const runtime = launch(owner, port);
      try {
        await runtime.waitForReport((report) => report.status === "ready", "ready report");
        const base = `http://127.0.0.1:${port}`;
        runtime.send({ format: CONTROL_FORMAT, owner: randomUUID(), action: "close" });
        runtime.send({ format: "archive-owned-runtime-control-v2", owner, action: "close" });
        await expectStillServing(base, runtime);
        assert.equal(
          runtime.messages.some((message) => message.status === "closed"),
          false,
          "Refused control messages must not emit closed",
        );
      } finally {
        await terminal(runtime);
      }
    });

    await step("ownerBoundCloseExitZero", async () => {
      const port = await ephemeralPort();
      const owner = randomUUID();
      const runtime = launch(owner, port);
      try {
        await runtime.waitForReport((report) => report.status === "ready", "ready report");
        runtime.send({ format: CONTROL_FORMAT, owner, action: "close" });
        const closed = await runtime.waitForReport((report) => report.status === "closed", "closed report");
        assert.equal(closed.owner, owner, "Closed report must be owner-bound");
        assert.equal(closed.port, port, "Closed report must be port-bound");
        assert.deepEqual(await runtime.exit, { code: 0, signal: null }, "Genuine close must exit 0");
      } finally {
        await terminal(runtime);
      }
    });

    await step("closeWithHeldConnectionExitZero", async () => {
      // #1757: a held renderer connection must not keep the production sidecar's close pending.
      const port = await ephemeralPort();
      const owner = randomUUID();
      const runtime = launch(owner, port);
      let socket: ReturnType<typeof connect> | undefined;
      try {
        await runtime.waitForReport((report) => report.status === "ready", "ready report");
        socket = connect(port, "127.0.0.1");
        socket.on("error", () => undefined);
        socket.write(`GET /api/health HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n`);
        await new Promise((resolve) => setTimeout(resolve, 200));
        const started = performance.now();
        runtime.send({ format: CONTROL_FORMAT, owner, action: "close" });
        const closed = await runtime.waitForReport((report) => report.status === "closed", "closed report", 9_000);
        assert.equal(closed.owner, owner, "Closed report must be owner-bound");
        assert.equal(closed.port, port, "Closed report must be port-bound");
        assert.deepEqual(await runtime.exit, { code: 0, signal: null }, "Close with a held connection must exit 0");
        const elapsed = performance.now() - started;
        assert.ok(elapsed < 9_000, `Close with a held connection took ${Math.round(elapsed)} ms`);
      } finally {
        socket?.destroy();
        await terminal(runtime);
      }
    });

    await step("closeDuringOpeningNoReady", async () => {
      const port = await ephemeralPort();
      const owner = randomUUID();
      const runtime = launch(owner, port);
      try {
        await runtime.waitForReport((report) => report.status === "opening", "opening report");
        runtime.send({ format: CONTROL_FORMAT, owner, action: "close" });
        const closed = await runtime.waitForReport((report) => report.status === "closed", "closed report");
        assert.equal(closed.owner, owner);
        assert.equal(closed.port, port);
        assert.deepEqual(await runtime.exit, { code: 0, signal: null });
        assert.equal(
          runtime.messages.some((message) => message.status === "ready"),
          false,
          "Early close during real validation must never publish readiness",
        );
      } finally {
        await terminal(runtime);
      }
    });

    await step("invalidPinRefusedWithoutReady", async () => {
      const port = await ephemeralPort();
      const runtime = launch(randomUUID(), port, "0".repeat(64));
      try {
        const ended = await runtime.exit;
        assert.equal(ended.code, 1, "Invalid checkpoint pin must fail the process");
        assert.equal(ended.signal, null);
        assert.equal(
          runtime.messages.some((message) => message.status === "failed"),
          true,
          "Invalid checkpoint pin must report failure",
        );
        assert.equal(runtime.messages.some((message) => message.status === "ready"), false);
      } finally {
        await terminal(runtime);
      }
    });

    await step("foreignPortRefusedListenerIntact", async () => {
      const owner = randomUUID();
      const foreign = createHttpServer((_request, response) => {
        response.writeHead(200, { "content-type": "text/plain" });
        response.end("foreign-listener");
      });
      await new Promise<void>((resolve, reject) => {
        foreign.once("error", reject);
        foreign.listen(0, "127.0.0.1", resolve);
      });
      const address = foreign.address();
      assert(address && typeof address === "object", "Foreign listener must bind an address");
      const port = address.port;
      assert(!OWNED_PORTS.has(port), `Refusing to occupy an owned launch port: ${port}`);
      const runtime = launch(owner, port);
      try {
        const ended = await runtime.exit;
        assert.equal(ended.code, 1, "A foreign listener must fail the runtime bind");
        assert.equal(runtime.messages.some((message) => message.status === "ready"), false);
        const intact = await fetch(`http://127.0.0.1:${port}/`);
        assert.equal(intact.status, 200);
        assert.equal(await intact.text(), "foreign-listener", "The foreign listener must remain intact");
      } finally {
        await terminal(runtime);
        await new Promise<void>((resolve, reject) => foreign.close((error) => (error ? reject(error) : resolve())));
      }
    });

    await step("disconnectDuringOpeningDrained", async () => {
      const port = await ephemeralPort();
      const owner = randomUUID();
      const runtime = launch(owner, port);
      try {
        await runtime.waitForReport((report) => report.status === "opening", "opening report");
        runtime.child.disconnect();
        assert.deepEqual(await runtime.exit, { code: 0, signal: null }, "Disconnect during opening must drain cleanly");
        assert.equal(runtime.messages.some((message) => message.status === "ready"), false);
      } finally {
        await terminal(runtime);
      }
    });

    await step("reopenReaderAdmissionAndPreservation", async () => {
      const lease = await fixture.acquireFreshValidatedLease();
      let reopened: ReturnType<typeof namedCollectionFixtureSnapshotOf>;
      try {
        reopened = namedCollectionFixtureSnapshotOf(lease.connection);
      } finally {
        lease.release();
      }
      assert.deepEqual(reopened, baseline, "Reopened logical snapshot must be exact");
      assert.deepEqual(await fixture.componentHashes(), componentHashes, "Component hashes must be preserved");
      assert.equal(await sha256File(checkpoint), pin, "Authored checkpoint pin must be preserved");
    });

    await step("olderSelectedStoreUpdatedBeforeOpening", async () => {
      const selection = join(fixture.root, "application-selection.json");
      const backupDirectory = join(fixture.root, "runtime-backups");
      const mediaDirectory = join(fixture.root, "runtime-media");
      await writeFile(
        selection,
        JSON.stringify({
          format: "mtg-tool-application-selection-v1",
          checkpoint: { path: checkpoint, sha256: pin },
          backupDirectory,
          mediaDirectory,
        }),
      );
      const port = await ephemeralPort();
      const owner = randomUUID();
      const runtime = startRuntime({ owner, port, checkpoint, pin, backupDirectory, mediaDirectory, selection });
      live.add(runtime);
      try {
        await runtime.waitForReport((report) => report.status === "ready", "ready report after the update");
        const wishlist = await fetch(`http://127.0.0.1:${port}/api/wishlists`);
        assert.equal(wishlist.status, 200, "The updated store must answer what the older one could not");
        await wishlist.arrayBuffer();
        const selected = JSON.parse(await readFile(selection, "utf8")) as { checkpoint: { path: string; sha256: string } };
        assert.notEqual(selected.checkpoint.path, checkpoint);
        assert.equal(await sha256File(selected.checkpoint.path), selected.checkpoint.sha256);
        assert.equal(await sha256File(checkpoint), pin, "The previous checkpoint stays as the fallback");
        runtime.send({ format: CONTROL_FORMAT, owner, action: "close" });
        assert.deepEqual(await runtime.exit, { code: 0, signal: null });
      } finally {
        await terminal(runtime);
      }
    });
  } finally {
    activeScenario = "final process drainage";
    // Never remove the native fixture while a failed scenario's child still owns it.
    await Promise.all([...live].map(terminal));
    activeScenario = "fixture disposal";
    await fixture.dispose();
  }
  return results;
}

if (process.argv.includes(CHILD_FLAG)) {
  let complete = false;
  process.once("beforeExit", () => {
    if (!complete) console.error(`Authored runtime test did not finish: ${activeScenario}`);
  });
  await runChild().then(
    (results) => { complete = true; process.stdout.write(`${JSON.stringify(results)}\n`); },
    (error: unknown) => {
      complete = true;
      process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
      process.exitCode = 1;
    },
  );
} else {
  const { expect, it } = await import("vitest");
  const expected = {
    readyHealthSearch: true,
    refusedForeignOwnerAndFormat: true,
    ownerBoundCloseExitZero: true,
    closeWithHeldConnectionExitZero: true,
    closeDuringOpeningNoReady: true,
    invalidPinRefusedWithoutReady: true,
    foreignPortRefusedListenerIntact: true,
    disconnectDuringOpeningDrained: true,
    reopenReaderAdmissionAndPreservation: true,
    olderSelectedStoreUpdatedBeforeOpening: true,
    sourceCliDirect: true,
    privateInputUsed: false,
  };
  it.skipIf(!NATIVE)(
    "launches the owned production source CLI and proves readiness, ownership, refusal, drain, and preservation",
    () => {
      const child = spawnSync(process.execPath, ["--import", "tsx", fileURLToPath(import.meta.url), CHILD_FLAG], {
        env: { ...process.env, SQLITE_USE_URI: "1" },
        windowsHide: true,
        encoding: "utf8",
        timeout: 420_000,
        maxBuffer: 4 * 1024 * 1024,
      });
      expect(child.status, child.stderr || child.stdout).toBe(0);
      expect(JSON.parse(child.stdout.trim())).toEqual(expected);
    },
    480_000,
  );
}
