import { spawn } from "node:child_process";
import { stopProcessTree } from "./process-tree.js";

interface SidecarReady {
  port: number;
  runtime?: unknown;
}

interface SidecarExit {
  code: number | null;
  signal: NodeJS.Signals | null;
  error?: Error;
}

interface SidecarClose {
  exit?: SidecarExit;
  timedOut: boolean;
}

export interface SidecarOptions {
  executable: string;
  entry: string;
  arguments: string[];
  environment: NodeJS.ProcessEnv;
  owner: string;
  cwd?: string;
  /** Hard limit for readiness; default 180 s covers first-run catalog stamping (#1192). */
  readyTimeoutMs?: number;
  /** Fires once if the engine is not ready after this long (default 30 s). */
  slowAfterMs?: number;
  onSlow?: () => void;
  onOutput?: (text: string) => void;
}

export interface Sidecar {
  readonly pid: number | undefined;
  readonly ready: Promise<SidecarReady>;
  readonly exited: Promise<SidecarExit>;
  /** Resolves once a first-run server reports that it selected its new store. */
  readonly firstRunComplete: Promise<void>;
  close(timeoutMs?: number): Promise<SidecarClose>;
  /** The user's confirmed Close completely: end this owned tree now. */
  stop(timeoutMs?: number): Promise<SidecarClose>;
}

function timeoutAfter(milliseconds: number): Promise<"timeout"> {
  return new Promise((done) => {
    const timer = setTimeout(() => done("timeout"), milliseconds);
    timer.unref();
  });
}

/**
 * Owns one packaged Node server: readiness and drain travel over the existing
 * archive-owned-runtime-v1 IPC messages, never over HTTP authority.
 */
export function startSidecar(options: SidecarOptions): Sidecar {
  const child = spawn(options.executable, [options.entry, ...options.arguments], {
    ...(options.cwd ? { cwd: options.cwd } : {}),
    env: { ...options.environment, MTG_RUNTIME_OWNER: options.owner },
    windowsHide: true,
    detached: process.platform !== "win32", // own process group, so stop() can end the whole tree
    stdio: ["ignore", "pipe", "pipe", "ipc"],
  });
  const append = (bytes: Buffer) => {
    const text = bytes.toString("utf8");
    if (text.trim()) options.onOutput?.(text);
  };
  child.stdout?.on("data", append);
  child.stderr?.on("data", append);

  let readySettled = false;
  let deadline: NodeJS.Timeout | undefined;
  let resolveReady!: (value: SidecarReady) => void;
  let rejectReady!: (error: Error) => void;
  const ready = new Promise<SidecarReady>((resolve, reject) => {
    resolveReady = (value) => {
      if (readySettled) return;
      readySettled = true;
      if (deadline) clearTimeout(deadline);
      resolve(value);
    };
    rejectReady = (error) => {
      if (readySettled) return;
      readySettled = true;
      if (deadline) clearTimeout(deadline);
      reject(error);
    };
  });
  // The owner handles the rejection; this only keeps an early exit from
  // surfacing as an unhandled rejection before that await runs.
  ready.catch(() => undefined);
  const hardLimit = options.readyTimeoutMs ?? 180_000;
  deadline = setTimeout(
    () => rejectReady(new Error(`The card engine did not report ready within ${hardLimit} ms`)),
    hardLimit,
  );
  deadline.unref();
  const slow = setTimeout(() => {
    if (!readySettled) options.onSlow?.();
  }, options.slowAfterMs ?? 30_000);
  slow.unref();
  void ready.then(
    () => clearTimeout(slow),
    () => clearTimeout(slow),
  );

  let resolveFirstRunComplete!: () => void;
  const firstRunComplete = new Promise<void>((resolve) => {
    resolveFirstRunComplete = resolve;
  });

  let exitValue: SidecarExit | undefined;
  let resolveExit!: (value: SidecarExit) => void;
  const exited = new Promise<SidecarExit>((resolve) => {
    resolveExit = resolve;
  });
  const finish = (result: SidecarExit) => {
    if (exitValue) return;
    exitValue = result;
    resolveExit(result);
    rejectReady(
      new Error(
        `The card engine exited before it was ready (code ${result.code ?? "unknown"}${result.error ? `: ${result.error.message}` : ""})`,
      ),
    );
  };
  child.once("exit", (code, signal) => finish({ code, signal }));
  child.once("error", (error) => finish({ code: null, signal: null, error }));

  child.on("message", (message: unknown) => {
    if (!message || typeof message !== "object") return;
    const value = message as { format?: unknown; owner?: unknown; status?: unknown; port?: unknown; runtime?: unknown };
    if (value.format !== "archive-owned-runtime-v1" || value.owner !== options.owner) return;
    if (value.status === "ready") {
      const port = Number(value.port);
      if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) {
        rejectReady(new Error("The card engine reported an invalid port"));
        return;
      }
      resolveReady({ port, runtime: value.runtime });
    } else if (value.status === "failed") {
      rejectReady(new Error("The card engine reported failed admission; see the desktop log"));
    } else if (value.status === "first-run-complete") {
      resolveFirstRunComplete();
    }
  });

  return {
    pid: child.pid,
    ready,
    exited,
    firstRunComplete,
    async close(timeoutMs = 10_000): Promise<SidecarClose> {
      if (exitValue) return { exit: exitValue, timedOut: false };
      if (child.connected && child.exitCode === null && child.signalCode === null) {
        try {
          child.send(
            { format: "archive-owned-runtime-control-v1", owner: options.owner, action: "close" },
            () => undefined,
          );
        } catch {
          // The channel closed first; the exit race below decides the outcome.
        }
      }
      const first = await Promise.race([exited, timeoutAfter(timeoutMs)]);
      if (first !== "timeout") return { exit: first, timedOut: false };
      child.kill();
      const second = await Promise.race([exited, timeoutAfter(5_000)]);
      return { exit: second === "timeout" ? undefined : second, timedOut: true };
    },
    async stop(timeoutMs = 10_000): Promise<SidecarClose> {
      if (exitValue) return { exit: exitValue, timedOut: false };
      if (child.pid !== undefined) await stopProcessTree(child.pid);
      const first = await Promise.race([exited, timeoutAfter(timeoutMs)]);
      if (first !== "timeout") return { exit: first, timedOut: false };
      child.kill();
      const second = await Promise.race([exited, timeoutAfter(5_000)]);
      return { exit: second === "timeout" ? undefined : second, timedOut: true };
    },
  };
}
