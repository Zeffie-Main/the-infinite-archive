import type { CatalogReadStore } from "@mtg-tool/data";

/**
 * Pre-pays the catalog verification check after startup and after a save.
 * Calls never block the caller; overlapping calls share one in-flight check
 * and request at most one follow-up for the newest state.
 */
export function createCatalogWarmUp(
  reader: Pick<CatalogReadStore, "warm"> | undefined,
  report: (error: unknown) => void = (error) => console.error("Catalog verification warm-up failed", error),
) {
  const warm = reader?.warm;
  let running: Promise<void> | undefined;
  let queued = false;
  let stopped = false;
  const run = () => {
    if (!warm || stopped) return;
    if (running) {
      queued = true;
      return;
    }
    running = (async () => {
      do {
        queued = false;
        try {
          await warm.call(reader);
        } catch (error) {
          // A failing reporter must not turn into a rejected idle() and a failed request.
          try {
            if (!stopped) report(error);
          } catch {}
        }
      } while (queued && !stopped);
    })().finally(() => {
      running = undefined;
      // A call that landed after the loop's last check still gets its check.
      if (queued && !stopped) run();
    });
  };
  return {
    get enabled() {
      return Boolean(warm);
    },
    afterStart: run,
    afterSave: run,
    stop() {
      stopped = true;
    },
    /** Await the current check; callers never need this for request handling. */
    idle: () => running ?? Promise.resolve(),
  };
}
