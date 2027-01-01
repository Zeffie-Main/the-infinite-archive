import { localImageSource } from "../image-source.js";
import type { Variant } from "../shared/types.js";
import { knownFaceImage } from "./card-face-flip.js";

/** Keeps the newest decoded images; older deck cards fall back to a normal request. */
const MAX_PRELOADED_IMAGES = 600;
const WARMUP_CONCURRENCY = 4;
const MAX_BACKS = 12;
export const DECK_ALTERNATE_WARMUP_LIMIT = 16;

// Module-level so retained Image objects also keep the browser's decoded copies
// alive after React effects for the old deck have been cleaned up.
const preloaded = new Map<string, HTMLImageElement>();
const inFlight = new Set<Promise<void>>();

export function nextDeckImageIdle(): Promise<void> {
  return new Promise((resolve) => {
    if (typeof requestIdleCallback === "function") requestIdleCallback(() => resolve());
    else setTimeout(resolve, 1);
  });
}

function preloadOne(url: string, fetchPriority: "high" | "low" = "low"): void {
  const image = new Image();
  preloaded.set(url, image);
  while (preloaded.size > MAX_PRELOADED_IMAGES) {
    const oldest = preloaded.keys().next().value;
    if (oldest === undefined) break;
    preloaded.delete(oldest);
  }
  image.decoding = "async";
  image.fetchPriority = fetchPriority;
  image.src = url;
  const request = image
    .decode()
    .catch(() => {
      // A failed image must not suppress the on-demand request or its fallback.
      if (preloaded.get(url) === image) preloaded.delete(url);
    })
    .finally(() => {
      inFlight.delete(request);
    });
  inFlight.add(request);
}

/** The first screen's front art, at high priority and ahead of the idle back/alternate batches. */
export async function preloadDeckFronts(urls: Iterable<string>, signal: AbortSignal): Promise<void> {
  if (typeof Image !== "function") return;
  for (const url of new Set(urls)) {
    if (signal.aborted || !url || preloaded.has(url)) continue;
    while (!signal.aborted && inFlight.size >= WARMUP_CONCURRENCY) await Promise.race(inFlight);
    if (signal.aborted || preloaded.has(url)) continue;
    preloadOne(url, "high");
  }
}

/** Share the transfer limit even when a deck or printing batch changes mid-flight. */
export async function preloadDeckImages(
  urls: Iterable<string>,
  attempted: Set<string>,
  signal: AbortSignal,
  kind: "back" | "alternate",
  highPriority = 0,
  /** URLs already painted on screen: the browser owns those requests. */
  inView?: ReadonlySet<string>,
): Promise<void> {
  if (typeof Image !== "function") return;
  const cap = kind === "back" ? MAX_BACKS : DECK_ALTERNATE_WARMUP_LIMIT;
  let started = 0;
  for (const url of new Set(urls)) {
    if (signal.aborted || attempted.size >= cap) return;
    if (!url || attempted.has(url) || preloaded.has(url) || inView?.has(url)) continue;
    if (kind === "alternate" && started % WARMUP_CONCURRENCY === 0) await nextDeckImageIdle();
    while (!signal.aborted && inFlight.size >= WARMUP_CONCURRENCY) await Promise.race(inFlight);
    if (signal.aborted || attempted.size >= cap) return;
    if (attempted.has(url) || preloaded.has(url) || inView?.has(url)) continue;
    attempted.add(url);
    preloadOne(url, started < highPriority ? "high" : "low");
    started += 1;
  }
}

/** Resolves when the pictures on screen have loaded or failed, or after limitMs, so other requests don't take their connections. */
export async function visibleImagesSettled(selector: string, limitMs = 1000): Promise<void> {
  const pending = [...document.querySelectorAll<HTMLImageElement>(selector)].filter((image) => {
    if (image.complete) return false;
    const rect = image.getBoundingClientRect();
    return rect.width > 0 && rect.top < window.innerHeight && rect.bottom > 0;
  });
  if (pending.length === 0) return;
  await new Promise<void>((resolve) => {
    let remaining = pending.length;
    const listeners = pending.flatMap((image) => {
      const done = () => {
        remaining -= 1;
        if (remaining === 0) finish();
      };
      image.addEventListener("load", done, { once: true });
      image.addEventListener("error", done, { once: true });
      return [[image, done] as const];
    });
    const finish = () => {
      window.clearTimeout(timer);
      for (const [image, done] of listeners) {
        image.removeEventListener("load", done);
        image.removeEventListener("error", done);
      }
      resolve();
    };
    const timer = window.setTimeout(finish, limitMs);
  });
}

export function preferredDeckBackSource(variant: Variant | undefined): string | undefined {
  const face = variant?.textFaces[1];
  const image = face && knownFaceImage(variant, face.faceIndex);
  if (!variant || !image) return undefined;
  return localImageSource(variant.printingId, image.faceIndex, image.normalUri.state === "known" ? "normal" : "small");
}

/** Test seam: the URLs still retained (and thus not garbage collected). */
export function preloadedImageUrls(): string[] {
  return [...preloaded.keys()];
}

/** Test seam: forget retained images between checks. */
export function resetPreloadedImages(): void {
  preloaded.clear();
}
