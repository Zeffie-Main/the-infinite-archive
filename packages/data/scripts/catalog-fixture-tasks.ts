// Authored test lifecycle only; never catalog, migration or write authority.
export class CatalogFixtureTasks {
  private readonly pending = new Set<Promise<unknown>>();
  private stopping = false;

  async run<T>(work: () => T | Promise<T>): Promise<T> {
    if (this.stopping) throw new Error("Fixture tasks stopped");
    const task = (async () => {
      const result = await work();
      // A runner timeout does not cancel promises. Refuse the next test step
      // after draining the current operation instead of racing fixture cleanup.
      if (this.stopping) throw new Error("Fixture tasks stopped");
      return result;
    })();
    this.pending.add(task);
    void task.then(() => this.pending.delete(task), () => this.pending.delete(task));
    return await task;
  }

  async stopAndDrain(deadlineMs = 30000): Promise<void> {
    if (!Number.isSafeInteger(deadlineMs) || deadlineMs <= 0) throw new Error("Positive fixture drain deadline required");
    this.stopping = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.allSettled([...this.pending]),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("Fixture work did not drain; retain the owned fixture")), deadlineMs);
        }),
      ]);
    } finally { clearTimeout(timer); }
  }
}
