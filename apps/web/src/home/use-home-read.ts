import { useEffect, useRef, useState } from "react";
import { readHomeCache, writeHomeCache } from "./home-cache.js";

/**
 * Shows the last answer at once, then refreshes it. Reads abort when Home is left;
 * a failed refresh keeps the last answer (or leaves the block empty when there is none).
 */
export function useHomeRead<T>(key: string, read: (signal: AbortSignal) => Promise<T>): T | undefined {
  const [value, setValue] = useState<T | undefined>(() => readHomeCache<T>(key));
  const readRef = useRef(read);
  readRef.current = read;
  useEffect(() => {
    const controller = new AbortController();
    readRef
      .current(controller.signal)
      .then((next) => {
        if (controller.signal.aborted) return;
        writeHomeCache(key, next);
        setValue(next);
      })
      .catch(() => {
        /* A failed read hides its own block; the last answer stays if there is one. */
      });
    return () => controller.abort();
  }, [key]);
  return value;
}
