// Read-only managed-backup worker transport. Core, native SQLite and storage
// traversal are imported only inside the owned child, so the caller's process
// can request inventory or a storage summary without opening or hashing any
// database itself.
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  type ManagedBackupStorageResult,
  managedBackupStorageResultSchema,
} from "@mtg-tool/shared";
import type { ManagedBackupContext, ManagedBackupInventory } from "./catalog-managed-backup.js";

const inventoryChildFlag = "--managed-inventory-child";
const storageChildFlag = "--managed-storage-child";
type WorkerOperation = "inventory" | "storage";
const inputLimit = 256 * 1024;
const stdoutLimit = 1024 * 1024;
const stderrLimit = 64 * 1024;
const defaultTimeoutMs = 300_000;
const maxTimeoutMs = 300_000;
const minTimeoutMs = 1;
const maxErrorMessage = 2_000;

export interface ManagedBackupInventoryWorkerOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  /** Trusted coordination hook. Abort handlers are installed before it is called. */
  onChildStarted?: (pid: number) => void;
}

export class ManagedInventoryWorkerError extends Error {
  readonly code?: string;
  readonly stderr?: string;

  constructor(
    message: string,
    options: { code?: string; cause?: unknown; stderr?: string } = {},
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "ManagedInventoryWorkerError";
    this.code = options.code;
    this.stderr = options.stderr;
  }
}

export class ManagedInventoryWorkerTimeoutError extends ManagedInventoryWorkerError {
  constructor(timeoutMs: number, operation: WorkerOperation = "inventory") {
    super(`Managed ${operation} worker timed out after ${timeoutMs} ms`);
    this.name = "ManagedInventoryWorkerTimeoutError";
  }
}

class InventoryWorkerProtocolError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "InventoryWorkerProtocolError";
  }
}

/**
 * Read inventory in an owned child process. The child is the only place Core
 * and native SQLite load; the parent validates the strict wire envelope and
 * returns the inventory already validated by the Core parser inside that child.
 */
export async function readManagedBackupInventory(
  context: ManagedBackupContext,
  options: ManagedBackupInventoryWorkerOptions = {},
): Promise<ManagedBackupInventory> {
  return runManagedWorker("inventory", context, options, (stdout) =>
    parseWorkerResponse(stdout, "inventory", "inventory", parseInventorySuccess),
  );
}

/**
 * Observe managed-recovery storage in the same owned child transport. Core,
 * native SQLite and the metadata-only storage traversal load only in the child;
 * the parent accepts only the strict Shared result DTO.
 */
export async function readManagedBackupStorageSummary(
  context: ManagedBackupContext,
  options: ManagedBackupInventoryWorkerOptions = {},
): Promise<ManagedBackupStorageResult> {
  return runManagedWorker("storage", context, options, (stdout) =>
    parseWorkerResponse(stdout, "storage", "storage", parseStorageSuccess),
  );
}

async function runManagedWorker<T>(
  operation: WorkerOperation,
  context: ManagedBackupContext,
  options: ManagedBackupInventoryWorkerOptions,
  parse: (stdout: string) => T,
): Promise<T> {
  const signal = options.signal;
  if (signal?.aborted) throw abortError(signal, operation);

  const timeoutMs = options.timeoutMs ?? defaultTimeoutMs;
  if (!Number.isFinite(timeoutMs) || timeoutMs < minTimeoutMs || timeoutMs > maxTimeoutMs)
    throw new RangeError(`timeoutMs must be a finite number from ${minTimeoutMs} to ${maxTimeoutMs}`);

  const serialized = JSON.stringify(context);
  if (signal?.aborted) throw abortError(signal, operation);
  if (typeof serialized !== "string") throw new TypeError(`Managed ${operation} context is not serializable`);
  const input = Buffer.from(serialized, "utf8");
  if (input.length > inputLimit) throw new RangeError(`Managed ${operation} context exceeds ${inputLimit} bytes`);

  const child = spawn(
    process.execPath,
    [
      "--import",
      "tsx",
      fileURLToPath(import.meta.url),
      operation === "inventory" ? inventoryChildFlag : storageChildFlag,
    ],
    {
      env: { ...process.env, SQLITE_USE_URI: "1" },
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    },
  );

  return await new Promise<T>((resolve, reject) => {
    let settled = false;
    let failure: Error | undefined;
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let stdoutChunks: Buffer[] = [];
    let stderrChunks: Buffer[] = [];
    let timer: NodeJS.Timeout | undefined;
    let abortListener: (() => void) | undefined;

    const killOwnedChild = () => {
      try {
        child.kill("SIGKILL");
      } catch {
        // The owned child may already have exited.
      }
    };
    const endInput = () => {
      if (child.stdin && !child.stdin.destroyed) {
        try {
          child.stdin.end();
        } catch {
          // The close event remains authoritative.
        }
      }
    };
    const fail = (error: Error) => {
      if (!failure) failure = error;
      killOwnedChild();
      endInput();
    };
    const cleanup = () => {
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
      if (abortListener && signal) signal.removeEventListener("abort", abortListener);
      endInput();
      stdoutChunks = [];
      stderrChunks = [];
    };

    child.stdin?.on("error", () => {
      // A closed child pipe is surfaced by the close event.
    });

    child.stdout?.on("data", (chunk: Buffer) => {
      if (failure) return;
      if (stdoutBytes + chunk.length > stdoutLimit) {
        fail(new ManagedInventoryWorkerError(`Managed ${operation} worker output exceeded 1 MiB`));
        return;
      }
      stdoutChunks.push(chunk);
      stdoutBytes += chunk.length;
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      const remaining = stderrLimit - stderrBytes;
      if (remaining <= 0) return;
      const bounded = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
      stderrChunks.push(Buffer.from(bounded));
      stderrBytes += bounded.length;
    });

    child.once("error", (error) => {
      fail(new ManagedInventoryWorkerError(`Managed ${operation} worker failed to start`, { cause: error }));
    });

    child.once("close", (code, exitSignal) => {
      if (settled) return;
      settled = true;
      const stdout = Buffer.concat(stdoutChunks).toString("utf8");
      const stderr = Buffer.concat(stderrChunks).toString("utf8").trim();
      cleanup();

      if (failure) {
        reject(failure);
        return;
      }
      if (code !== 0) {
        reject(
          new ManagedInventoryWorkerError(
            code === null
              ? `Managed ${operation} worker exited on signal ${exitSignal ?? "unknown"}`
              : `Managed ${operation} worker exited with code ${code}`,
            stderr ? { stderr } : {},
          ),
        );
        return;
      }
      try {
        resolve(parse(stdout));
      } catch (error) {
        reject(error);
      }
    });

    timer = setTimeout(() => fail(new ManagedInventoryWorkerTimeoutError(timeoutMs, operation)), timeoutMs);

    if (signal) {
      abortListener = () => fail(abortError(signal, operation));
      signal.addEventListener("abort", abortListener, { once: true });
      if (signal.aborted) fail(abortError(signal, operation));
    }

    if (child.pid === undefined) {
      fail(new ManagedInventoryWorkerError(`Managed ${operation} worker did not receive an owned process`));
    } else if (options.onChildStarted) {
      try {
        options.onChildStarted(child.pid);
      } catch (error) {
        fail(error instanceof Error ? error : new Error("onChildStarted failed"));
      }
    }

    if (!failure) {
      try {
        child.stdin?.end(input);
      } catch (error) {
        fail(error instanceof Error ? error : new Error(`Managed ${operation} worker input could not be sent`));
      }
    }
  });
}

function abortError(signal: AbortSignal, operation: WorkerOperation): Error {
  if (signal.reason instanceof Error) return signal.reason;
  const error = new Error(`Managed ${operation} worker was aborted`);
  error.name = "AbortError";
  return error;
}

function boundedMessage(message: string): string {
  return message.length > maxErrorMessage ? `${message.slice(0, maxErrorMessage)}...` : message;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isInventoryEnvelope(value: unknown): value is ManagedBackupInventory {
  if (!isRecord(value)) return false;
  if (typeof value.enrolled !== "boolean") return false;
  if (value.current !== null && !isRecord(value.current)) return false;
  if (value.pendingRetirement !== null && !isRecord(value.pendingRetirement)) return false;
  if (value.journal !== null && !isRecord(value.journal)) return false;
  if (!Array.isArray(value.candidates)) return false;
  return value.candidates.every(
    (candidate) =>
      isRecord(candidate) &&
      typeof candidate.path === "string" &&
      candidate.path.length > 0 &&
      isRecord(candidate.identity) &&
      typeof candidate.operationId === "string" &&
      candidate.operationId.length > 0 &&
      typeof candidate.bundlePath === "string" &&
      candidate.bundlePath.length > 0 &&
      typeof candidate.hasBundle === "boolean" &&
      Array.isArray(candidate.members) &&
      candidate.members.every((member) => typeof member === "string"),
  );
}

function malformedResponse(operation: WorkerOperation, detail: string): ManagedInventoryWorkerError {
  return new ManagedInventoryWorkerError(`Malformed managed ${operation} worker response: ${detail}`);
}

function parseInventorySuccess(value: unknown): ManagedBackupInventory {
  if (!isInventoryEnvelope(value)) throw malformedResponse("inventory", "invalid inventory envelope");
  return value;
}

function parseStorageSuccess(value: unknown): ManagedBackupStorageResult {
  const parsed = managedBackupStorageResultSchema.safeParse(value);
  if (!parsed.success) throw malformedResponse("storage", "invalid storage summary");
  return parsed.data;
}

function parseWorkerResponse<T>(
  stdout: string,
  operation: WorkerOperation,
  successKey: string,
  parseSuccess: (value: unknown) => T,
): T {
  const trimmed = stdout.trim();
  if (!trimmed) throw malformedResponse(operation, "empty output");
  let value: unknown;
  try {
    value = JSON.parse(trimmed);
  } catch {
    throw malformedResponse(operation, "output is not JSON");
  }
  if (!isRecord(value)) throw malformedResponse(operation, "output is not an object");

  if (value.ok === true) {
    if (Object.keys(value).sort().join(",") !== [successKey, "ok"].sort().join(","))
      throw malformedResponse(operation, "unexpected success fields");
    return parseSuccess(value[successKey]);
  }

  if (value.ok === false) {
    if (Object.keys(value).sort().join(",") !== "error,ok")
      throw malformedResponse(operation, "unexpected failure fields");
    const remote = value.error;
    if (!isRecord(remote) || typeof remote.message !== "string" || remote.message.length === 0)
      throw malformedResponse(operation, "invalid failure envelope");
    const remoteKeys = Object.keys(remote).sort().join(",");
    if (remoteKeys !== "code,message" && remoteKeys !== "message")
      throw malformedResponse(operation, "unexpected failure fields");
    if (remote.code !== undefined && typeof remote.code !== "string")
      throw malformedResponse(operation, "invalid failure code");
    const code = typeof remote.code === "string" ? remote.code : undefined;
    throw new ManagedInventoryWorkerError(
      boundedMessage(remote.message),
      code === undefined ? {} : { code },
    );
  }

  throw malformedResponse(operation, "missing ok status");
}

async function readChildInput(operation: WorkerOperation): Promise<string> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of process.stdin) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bytes += buffer.length;
    if (bytes > inputLimit)
      throw new InventoryWorkerProtocolError(
        "input-too-large",
        `Managed ${operation} worker input exceeded 256 KiB`,
      );
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function writeChildEnvelope(value: unknown, operation: WorkerOperation): Promise<void> {
  const serialized = JSON.stringify(value);
  if (typeof serialized !== "string")
    throw new InventoryWorkerProtocolError(
      "invalid-input",
      `Managed ${operation} worker result is not serializable`,
    );
  if (Buffer.byteLength(serialized, "utf8") > stdoutLimit)
    throw new InventoryWorkerProtocolError(
      "output-too-large",
      `Managed ${operation} result exceeded the 1 MiB worker bound`,
    );
  await new Promise<void>((resolve, reject) => {
    process.stdout.write(serialized, (error) => {
      if (error) reject(error);
      else resolve();
    });
  });
}

function describeChildError(
  error: unknown,
  core: typeof import("./catalog-managed-backup.js") | undefined,
  operation: WorkerOperation,
): { code?: string; message: string } {
  if (error instanceof InventoryWorkerProtocolError)
    return { code: error.code, message: boundedMessage(error.message) };
  if (core && error instanceof core.ManagedBackupError)
    return { code: error.code, message: boundedMessage(error.message) };
  return { message: `Managed ${operation} read failed` };
}

async function runManagedWorkerChild(operation: WorkerOperation): Promise<void> {
  let core: typeof import("./catalog-managed-backup.js") | undefined;
  let exitCode = 0;
  try {
    const payload = await readChildInput(operation);
    let context: unknown;
    try {
      context = JSON.parse(payload);
    } catch {
      throw new InventoryWorkerProtocolError(
        "invalid-input",
        `Managed ${operation} worker input is not JSON`,
      );
    }
    core = await import("./catalog-managed-backup.js");
    if (operation === "inventory") {
      const inventory = core.parseManagedBackupInventory(await core.readInventory(context));
      await writeChildEnvelope({ ok: true, inventory }, operation);
    } else {
      const storage = await import("./catalog-managed-backup-storage.js");
      const summary = managedBackupStorageResultSchema.parse(await storage.readManagedBackupStorage(context));
      await writeChildEnvelope({ ok: true, storage: summary }, operation);
    }
  } catch (error) {
    try {
      await writeChildEnvelope({ ok: false, error: describeChildError(error, core, operation) }, operation);
    } catch {
      exitCode = 1;
    }
  } finally {
    process.stdin.destroy();
    process.exitCode = exitCode;
  }
}

if (process.argv.includes(storageChildFlag)) await runManagedWorkerChild("storage");
else if (process.argv.includes(inventoryChildFlag)) await runManagedWorkerChild("inventory");
