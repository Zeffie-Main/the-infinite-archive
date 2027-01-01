// Session-only window-scroll preservation per surface (CAT-02-FU7). Positions
// live in a module map for the current page session only; nothing is persisted.
import { useEffect, useLayoutEffect, useRef } from "react";

const positions = new Map<string, number>();

/**
 * Restores the window scroll position when `key` changes (returning to a
 * surface via Back, preview close, or a tab switch) and starts at the top when
 * `resetSignal` changes (filters/sort/search replaced that surface's content).
 */
export function useSurfaceScroll(key: string, resetSignal: unknown): void {
  const currentKey = useRef(key);
  const currentY = useRef(0);
  const lastReset = useRef(resetSignal);

  useEffect(() => {
    const onScroll = () => { currentY.current = window.scrollY; };
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => window.removeEventListener("scroll", onScroll);
  }, []);

  useLayoutEffect(() => {
    const contentReplaced = lastReset.current !== resetSignal;
    lastReset.current = resetSignal;
    const surfaceChanged = currentKey.current !== key;
    if (surfaceChanged) {
      positions.set(currentKey.current, currentY.current);
      currentKey.current = key;
    }
    if (contentReplaced) {
      positions.set(key, 0);
      window.scrollTo({ top: 0 });
    } else if (surfaceChanged) {
      window.scrollTo({ top: positions.get(key) ?? 0 });
    }
  }, [key, resetSignal]);
}
