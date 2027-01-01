import { rename } from "node:fs/promises";
import { setTimeout } from "node:timers/promises";

/** Replaces a file atomically, retrying the rename on Windows read clashes. */
export async function replaceFile(from: string, to: string): Promise<void> {
  const retryDelays = [20, 50, 100, 200, 400];
  for (let attempt = 0; ; attempt += 1) {
    try {
      await rename(from, to);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      const retryable = code === "EPERM" || code === "EACCES" || code === "EBUSY";
      if (!retryable || attempt === retryDelays.length) throw error;
      await setTimeout(retryDelays[attempt]!);
    }
  }
}
