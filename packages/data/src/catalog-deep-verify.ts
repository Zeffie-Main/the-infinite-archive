import type { CatalogVerificationProgress } from "@mtg-tool/shared";
import { performance } from "node:perf_hooks";
import { Worker } from "node:worker_threads";

/** Named deep checks the background worker knows; each opens the immutable catalog itself. */
export interface CatalogDeepJob {
  job: "legacy-catalog" | "candidate-catalog" | "sqlite-integrity";
  data?: unknown;
}
export interface CatalogDeepRun {
  done: Promise<void>;
  terminate(): void;
}

interface WorkerMessage {
  progress?: CatalogVerificationProgress;
  ok?: boolean;
  error?: string;
}

/** What the status route may add while or after verification: a live measurement or the failure reason. */
export interface CatalogVerificationRuntime {
  progress?: CatalogVerificationProgress;
  error?: string;
}

let runtime: CatalogVerificationRuntime = {};

export function catalogVerificationRuntime(): CatalogVerificationRuntime {
  return { ...runtime };
}

/**
 * The single worker-message transition behind the verification status route.
 * Progress and a failure reason never coexist: a terminal message replaces the
 * measurement, so a finished check can never keep publishing a stale counter.
 */
export function recordCatalogVerificationMessage(message: WorkerMessage): void {
  // The wire allows 1..500 trimmed characters; an oversized reason must not break the status route.
  const error = message.error?.trim().slice(0, 500);
  runtime = message.progress ? { progress: message.progress } : !message.ok && error ? { error } : {};
}

let queue: Promise<void> = Promise.resolve();

/** Only one catalog deep verification runs at a time, including across components. */
export function startCatalogDeepVerification(
  path: string,
  request: CatalogDeepJob,
  sha256: string,
  onProgress?: (progress: CatalogVerificationProgress) => void,
): CatalogDeepRun {
  let active: CatalogDeepRun | undefined;
  let cancelled = false;
  const done = queue.then(async () => {
    if (cancelled) throw new Error("Catalog verification cancelled");
    recordCatalogVerificationMessage({});
    const started = performance.now();
    active = startWorker(path, request, sha256, onProgress);
    try {
      await active.done;
    } finally {
      // One log line per component so a slow refresh shows what the background verification cost.
      try {
        console.error(`[catalog] deep-verify ${request.job} ${Math.round(performance.now() - started)} ms`);
      } catch {
        /* Diagnostic only. */
      }
    }
  });
  queue = done.catch(() => {});
  return {
    done,
    terminate: () => {
      cancelled = true;
      active?.terminate();
    },
  };
}

/** Same source/dist worker bootstrap as the maintenance workers: tsx only when running from .ts. */
function startWorker(
  path: string,
  request: CatalogDeepJob,
  sha256: string,
  onProgress?: (progress: CatalogVerificationProgress) => void,
): CatalogDeepRun {
  const sourceRuntime = import.meta.url.endsWith(".ts");
  const worker = new Worker(
    `const {workerData}=require('node:worker_threads');
    ${sourceRuntime ? "import('tsx/esm/api').then(({register})=>{register();return import(workerData.entry);})" : "import(workerData.entry)"}.catch(error=>{throw error;});`,
    {
      eval: true,
      ...(sourceRuntime ? {} : { execArgv: [] }),
      workerData: {
        entry: new URL(`./catalog-deep-verify-worker.${sourceRuntime ? "ts" : "js"}`, import.meta.url).href,
        path,
        request,
        sha256,
      },
    },
  );
  const done = new Promise<void>((resolve, reject) => {
    let settled = false;
    const settle = (error?: Error) => {
      if (settled) return;
      settled = true;
      if (error) reject(error);
      else resolve();
    };
    worker.on("message", (message: WorkerMessage) => {
      if (message.progress) {
        recordCatalogVerificationMessage(message);
        onProgress?.(message.progress);
        return;
      }
      recordCatalogVerificationMessage(message);
      settle(message.ok ? undefined : new Error(message.error ?? "Deep catalog verification failed"));
    });
    worker.on("error", (error) => {
      recordCatalogVerificationMessage({ error: error.message });
      settle(error);
    });
    worker.on("exit", (code) => {
      if (settled) return;
      const error = new Error(`Deep catalog verification worker exited (${code}) without a result`);
      recordCatalogVerificationMessage({ error: error.message });
      settle(error);
    });
  });
  return { done, terminate: () => void worker.terminate() };
}
