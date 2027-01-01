import { Worker } from "node:worker_threads";
import {
  type DeckBuildabilityInput,
  type DeckBuildabilityResult,
  deckBuildabilityResultSchema,
} from "@mtg-tool/shared";
import { COMPARISON_MAX_RESULT_BYTES } from "./comparison-worker.js";

const DEFAULT_TIMEOUT_MS = 60_000;

export type ComparisonRunnerErrorCode =
  | "comparison-closed"
  | "comparison-busy"
  | "comparison-aborted"
  | "comparison-timeout"
  | "comparison-worker-failed"
  | "comparison-protocol";

const DEFAULT_MESSAGES: Record<ComparisonRunnerErrorCode, string> = {
  "comparison-closed": "The comparison runner is closed",
  "comparison-busy": "A deck comparison is already running",
  "comparison-aborted": "The deck comparison was aborted",
  "comparison-timeout": "The deck comparison timed out",
  "comparison-worker-failed": "The comparison worker failed",
  "comparison-protocol": "The comparison worker returned an invalid result",
};

export class ComparisonRunnerError extends Error {
  readonly code: ComparisonRunnerErrorCode;

  constructor(code: ComparisonRunnerErrorCode, message = DEFAULT_MESSAGES[code]) {
    super(message);
    this.name = "ComparisonRunnerError";
    this.code = code;
  }
}

/** The narrow worker surface the runner relies on; tests may substitute a controlled worker. */
export interface ComparisonWorkerLike {
  on(event: "message", listener: (message: unknown) => void): unknown;
  on(event: "error", listener: (error: Error) => void): unknown;
  on(event: "exit", listener: (code: number) => void): unknown;
  postMessage(value: unknown): void;
  terminate(): Promise<number>;
}

type DeckBuildabilityPair = [DeckBuildabilityResult, DeckBuildabilityResult];

type ComparisonWorkerFactory = () => ComparisonWorkerLike;

export interface ComparisonRunnerOptions {
  readonly timeoutMs?: number;
  /** Test seam; production always uses the real worker thread. */
  readonly createWorker?: ComparisonWorkerFactory;
  /** Called when `terminate()` cannot stop the worker. Defaults to a local stderr log. */
  readonly onTerminateError?: (error: unknown) => void;
}

export interface ComparisonRunner {
  readonly busy: boolean;
  run(input: DeckBuildabilityInput, signal?: AbortSignal): Promise<DeckBuildabilityResult>;
  /** One worker run that returns the exact and relaxed compares together. */
  runPair(input: DeckBuildabilityInput, signal?: AbortSignal): Promise<DeckBuildabilityPair>;
  close(): Promise<void>;
}

interface ResultMessage {
  readonly id: number;
  readonly kind: "result";
  readonly json: string;
}

interface ErrorMessage {
  readonly id: number;
  readonly kind: "error";
}

type WorkerMessage = ResultMessage | ErrorMessage;

function readWorkerMessage(value: unknown): WorkerMessage | null {
  if (typeof value !== "object" || value === null) return null;
  if (!("id" in value) || typeof value.id !== "number") return null;
  if (!("kind" in value)) return null;
  if (value.kind === "result") {
    if ("json" in value && typeof value.json === "string") return { id: value.id, kind: "result", json: value.json };
    return null;
  }
  if (value.kind === "error") return { id: value.id, kind: "error" };
  return null;
}

function createDefaultWorkerFactory(): ComparisonWorkerFactory {
  const sourceRuntime = import.meta.url.endsWith(".ts");
  const entry = new URL(`./comparison-worker.${sourceRuntime ? "ts" : "js"}`, import.meta.url).href;
  const bootstrap = `const {workerData}=require('node:worker_threads');
${sourceRuntime ? "import('tsx/esm/api').then(({register})=>{register();return import(workerData.entry);})" : "import(workerData.entry)"}.catch(error=>{throw error;});`;
  return () =>
    new Worker(bootstrap, {
      eval: true,
      resourceLimits: { maxOldGenerationSizeMb: 128 },
      ...(sourceRuntime ? {} : { execArgv: [] }),
      workerData: { entry },
    });
}

function stopWorker(worker: ComparisonWorkerLike, onTerminateError: (error: unknown) => void): Promise<void> {
  try {
    return worker.terminate().then(
      () => undefined,
      (error) => {
        onTerminateError(error);
      },
    );
  } catch (error) {
    onTerminateError(error);
    return Promise.resolve();
  }
}

interface ActiveComparison {
  readonly id: number;
  onMessage(message: unknown): void;
  onWorkerError(error: Error): void;
  onWorkerExit(code: number): void;
}

type ComparisonDecision<T> = { readonly result: T } | { readonly failure: ComparisonRunnerError };

export function createComparisonRunner(options: ComparisonRunnerOptions = {}): ComparisonRunner {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new RangeError("timeoutMs must be a positive finite number");
  const createWorker = options.createWorker ?? createDefaultWorkerFactory();
  const onTerminateError =
    options.onTerminateError ??
    ((error: unknown) => {
      console.error("Comparison worker termination failed", error);
    });

  let worker: ComparisonWorkerLike | null = null;
  let active: ActiveComparison | null = null;
  let abortActive: AbortController | undefined;
  let activeDone: Promise<void> | null = null;
  let closed = false;
  let nextId = 1;

  function attach(target: ComparisonWorkerLike): void {
    target.on("message", (message) => {
      if (worker !== target) return;
      active?.onMessage(message);
    });
    target.on("error", (error) => {
      if (worker !== target) return;
      const current = active;
      if (current !== null) {
        current.onWorkerError(error);
        return;
      }
      worker = null;
      void stopWorker(target, onTerminateError);
    });
    target.on("exit", (code) => {
      if (worker !== target) return;
      worker = null;
      active?.onWorkerExit(code);
    });
  }

  function ensureWorker(): ComparisonWorkerLike {
    if (worker !== null) return worker;
    const created = createWorker();
    worker = created;
    attach(created);
    return created;
  }

  function launch<T>(
    input: DeckBuildabilityInput,
    signal: AbortSignal | undefined,
    pair: boolean,
    decode: (json: string, input: DeckBuildabilityInput) => T | ComparisonRunnerError,
  ): Promise<T> {
    if (closed) return Promise.reject(new ComparisonRunnerError("comparison-closed"));
    if (active !== null) return Promise.reject(new ComparisonRunnerError("comparison-busy"));
    if (signal?.aborted) return Promise.reject(new ComparisonRunnerError("comparison-aborted"));

    let target: ComparisonWorkerLike;
    try {
      target = ensureWorker();
    } catch {
      return Promise.reject(new ComparisonRunnerError("comparison-worker-failed"));
    }

    const abort = new AbortController();
    const combined = signal ? AbortSignal.any([signal, abort.signal]) : abort.signal;
    const id = nextId++;
    abortActive = abort;

    const task = new Promise<T>((resolve, reject) => {
      let decision: ComparisonDecision<T> | undefined;
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;

      const clearTimer = () => {
        if (timer === undefined) return;
        clearTimeout(timer);
        timer = undefined;
      };

      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimer();
        combined.removeEventListener("abort", onAbort);
        if (active?.id === id) {
          active = null;
          abortActive = undefined;
        }
        if (decision === undefined)
          reject(
            new ComparisonRunnerError("comparison-worker-failed", "The comparison worker stopped without a result"),
          );
        else if ("result" in decision) resolve(decision.result);
        else reject(decision.failure);
      };

      const fail = (failure: ComparisonRunnerError) => {
        if (decision !== undefined || settled) return;
        decision = { failure };
        clearTimer();
        // Restart from a fresh worker on the next run: a timeout, abort, crash or
        // protocol failure may leave the warm worker unhealthy or mid-run.
        if (worker === target) worker = null;
        void stopWorker(target, onTerminateError).then(finish);
      };

      const onAbort = () => fail(new ComparisonRunnerError("comparison-aborted"));

      active = {
        id,
        onMessage(message) {
          if (settled || decision !== undefined) return;
          const parsed = readWorkerMessage(message);
          if (parsed === null) {
            fail(new ComparisonRunnerError("comparison-protocol"));
            return;
          }
          if (parsed.id !== id) return;
          if (parsed.kind === "error") {
            fail(new ComparisonRunnerError("comparison-worker-failed"));
            return;
          }
          if (Buffer.byteLength(parsed.json, "utf8") > COMPARISON_MAX_RESULT_BYTES) {
            fail(
              new ComparisonRunnerError("comparison-protocol", "The comparison worker returned an oversized result"),
            );
            return;
          }

          const decoded = decode(parsed.json, input);
          if (decoded instanceof ComparisonRunnerError) {
            fail(decoded);
            return;
          }
          decision = { result: decoded };
          finish();
        },
        onWorkerError(error) {
          fail(new ComparisonRunnerError("comparison-worker-failed", error.message));
        },
        onWorkerExit(code) {
          if (decision === undefined)
            decision = {
              failure: new ComparisonRunnerError(
                "comparison-worker-failed",
                `Comparison worker exited (${code}) without a result`,
              ),
            };
          finish();
        },
      };

      if (combined.aborted) {
        onAbort();
        return;
      }
      combined.addEventListener("abort", onAbort, { once: true });
      // Close the registration race: an abort between the check and `addEventListener`
      // would otherwise leave the worker running unattended.
      if (combined.aborted) {
        onAbort();
        return;
      }

      try {
        // postMessage already structured-clones; a second copy would only add
        // per-run latency on the largest collections.
        target.postMessage({ id, input, pair });
      } catch {
        fail(new ComparisonRunnerError("comparison-worker-failed"));
        return;
      }
      if (decision === undefined && !settled)
        timer = setTimeout(() => fail(new ComparisonRunnerError("comparison-timeout")), timeoutMs);
    });
    activeDone = task.then(
      () => undefined,
      () => undefined,
    );
    return task;
  }

  return {
    get busy() {
      return active !== null;
    },
    run(input, signal) {
      return launch(input, signal, false, decodeSingleResult);
    },
    runPair(input, signal) {
      return launch(input, signal, true, decodePairResult);
    },
    async close() {
      closed = true;
      abortActive?.abort();
      const current = activeDone;
      if (current !== null) await current;
      const target = worker;
      worker = null;
      if (target !== null) await stopWorker(target, onTerminateError);
    },
  };
}

function parseResult(json: string): unknown {
  try {
    return JSON.parse(json);
  } catch {
    return undefined;
  }
}

function belongsToInput(result: DeckBuildabilityResult, input: DeckBuildabilityInput): boolean {
  return result.deckId === input.deckId && result.versionId === input.versionId;
}

function decodeSingleResult(
  json: string,
  input: DeckBuildabilityInput,
): DeckBuildabilityResult | ComparisonRunnerError {
  const validated = deckBuildabilityResultSchema.safeParse(parseResult(json));
  if (!validated.success) return new ComparisonRunnerError("comparison-protocol");
  if (!belongsToInput(validated.data, input))
    return new ComparisonRunnerError("comparison-protocol", "The comparison result belongs to another deck version");
  return validated.data;
}

function decodePairResult(json: string, input: DeckBuildabilityInput): DeckBuildabilityPair | ComparisonRunnerError {
  const validated = deckBuildabilityResultSchema.array().length(2).safeParse(parseResult(json));
  if (!validated.success) return new ComparisonRunnerError("comparison-protocol");
  const [exact, relaxed] = validated.data;
  if (!exact || !relaxed || !belongsToInput(exact, input) || !belongsToInput(relaxed, input))
    return new ComparisonRunnerError("comparison-protocol", "The comparison result belongs to another deck version");
  if (
    (exact.state === "compared" && exact.options.useSpecifiedVersions !== true) ||
    (relaxed.state === "compared" && relaxed.options.useSpecifiedVersions !== false)
  )
    return new ComparisonRunnerError("comparison-protocol", "The comparison pair is not exact and relaxed");
  return [exact, relaxed];
}
