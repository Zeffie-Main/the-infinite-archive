import type { Sidecar } from "./sidecar.js";

export function isPrepareRequest(argv: readonly string[]): boolean {
  return argv.includes("--prepare");
}

export type PrepareEngine = Pick<Sidecar, "firstRunComplete" | "exited" | "close" | "stop">;

export interface PrepareSteps {
  hasSelection(): Promise<boolean>;
  start(): Promise<PrepareEngine>;
  isPreparing(): Promise<boolean>;
  recordVersion(): Promise<void>;
  timeoutMs?: number;
  pollMs?: number;
}

const defaultTimeoutMs = 10 * 60 * 1_000;
const defaultPollMs = 2_000;

export async function prepareStore(steps: PrepareSteps): Promise<void> {
  if (await steps.hasSelection()) return;
  const engine = await steps.start();
  const pollMs = steps.pollMs ?? defaultPollMs;
  let stopped = false;
  let timeoutTimer: NodeJS.Timeout | undefined;
  let pollTimer: NodeJS.Timeout | undefined;
  let wake: (() => void) | undefined;
  const sleepPoll = (): Promise<void> =>
    new Promise((resolve) => {
      if (stopped) {
        resolve();
        return;
      }
      wake = resolve;
      pollTimer = setTimeout(() => {
        pollTimer = undefined;
        wake = undefined;
        resolve();
      }, pollMs);
      pollTimer.unref();
    });
  const stopPolling = () => {
    stopped = true;
    if (pollTimer) clearTimeout(pollTimer);
    pollTimer = undefined;
    wake?.();
    wake = undefined;
  };
  const watchPreparing = async (): Promise<void> => {
    while (!stopped) {
      let preparing = true;
      try {
        preparing = await steps.isPreparing();
      } catch {
        // A busy engine still counts as preparing.
      }
      if (stopped) return;
      if (!preparing) {
        // Completion can be reported between two polls, so allow one more interval.
        await sleepPoll();
        if (stopped) return;
        throw new Error("The included card data could not be used");
      }
      await sleepPoll();
    }
  };
  try {
    const timeout = new Promise<never>((_resolve, reject) => {
      timeoutTimer = setTimeout(
        () => reject(new Error("The card database was not ready in time")),
        steps.timeoutMs ?? defaultTimeoutMs,
      );
      timeoutTimer.unref();
    });
    try {
      await Promise.race([
        engine.firstRunComplete,
        engine.exited.then(() => {
          throw new Error("The card engine stopped before the card database was ready");
        }),
        timeout,
        watchPreparing(),
      ]);
    } finally {
      if (timeoutTimer) clearTimeout(timeoutTimer);
      stopPolling();
    }
    const closed = await engine.close(10_000);
    if (closed.timedOut) throw new Error("The card engine did not close in time");
    await steps.recordVersion();
  } catch (error) {
    await engine.stop(10_000).catch(() => undefined);
    throw error;
  }
}
