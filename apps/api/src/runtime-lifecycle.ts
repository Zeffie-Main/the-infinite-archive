/** Process ownership only. Opening stores still performs the full production admission. */
export type RuntimeStage = "opening" | "building" | "listening" | "ready" | "draining" | "closed" | "failed";

interface RuntimeResources {
  close(): void | Promise<unknown>;
}

export function createRuntimeLifecycle<Stores extends RuntimeResources, Server extends RuntimeResources>(options: {
  open(): Promise<Stores>;
  build(stores: Stores): Promise<Server>;
  listen(server: Server): Promise<unknown>;
  report(stage: RuntimeStage, error?: unknown): void;
}) {
  let stores: Stores | undefined;
  let server: Server | undefined;
  let requested = false;
  let cleanup: Promise<void> | undefined;
  let closing: Promise<void> | undefined;

  function drain() {
    cleanup ??= Promise.resolve().then(async () => {
      options.report("draining");
      // HTTP owns in-flight requests/maintenance. Stores close only after it drains.
      // If that drain fails, do not free databases beneath potentially live work.
      // The owner must treat the process as failed, never as a clean shutdown.
      await server?.close();
      await stores?.close();
    });
    return cleanup;
  }

  // Start in a microtask so the owner can install close/disconnect handlers first.
  const ready = Promise.resolve().then(async (): Promise<"ready" | "cancelled"> => {
    try {
      if (requested) { await drain(); return "cancelled"; }
      options.report("opening");
      stores = await options.open();
      // Startup validation is not interrupted halfway through native recovery.
      // A close received while opening waits, then drains without publishing HTTP.
      if (requested) { await drain(); return "cancelled"; }
      options.report("building");
      server = await options.build(stores);
      if (requested) { await drain(); return "cancelled"; }
      options.report("listening");
      await options.listen(server);
      if (requested) { await drain(); return "cancelled"; }
      options.report("ready");
      return "ready";
    } catch (error) {
      let failure = error;
      try { await drain(); } catch (drainError) {
        if (drainError !== error) failure = new AggregateError([error, drainError], "Runtime startup and drainage failed");
      }
      options.report("failed", failure);
      throw failure;
    }
  });

  return {
    ready,
    close() {
      requested = true;
      closing ??= ready.then(async () => {
        try { await drain(); } catch (error) { options.report("failed", error); throw error; }
        options.report("closed");
      });
      return closing;
    },
  };
}
