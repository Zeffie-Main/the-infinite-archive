import { type DeckEntry, type Finish } from "@mtg-tool/shared";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { preload } from "react-dom";
import { buildApiQuery, readApiJson } from "../api/client.js";
import { readPrintingPreviewBatch } from "../cards/printing-preview-reader.js";
import { requireBrowserResult } from "../cards/printing-wire.js";
import { localImageSource } from "../image-source.js";
import type { Variant } from "../shared/types.js";
import type { DeckEntryFacts } from "./deck-facts.js";
import { defaultDeckPreviewEntry, type DeckHoverPreviewState } from "./deck-hover-preview.js";
import { deckPreviewTarget } from "./deck-navigation.js";
import {
  DECK_ALTERNATE_WARMUP_LIMIT,
  nextDeckImageIdle,
  preferredDeckBackSource,
  preloadDeckFronts,
  preloadDeckImages,
} from "./image-preload.js";

/** One warm-up request carries at most this many printings before yielding to idle. */
const DECK_PREVIEW_BATCH_SIZE = 25;

const NO_ENTRIES: DeckEntry[] = [];

function visibleDeckRows(): HTMLElement[] {
  return Array.from(document.querySelectorAll<HTMLElement>(".deck-entry-row[data-entry-id]")).filter((row) => {
    const { top, right, bottom, left, width, height } = row.getBoundingClientRect();
    return width > 0 && height > 0 && bottom > 0 && top < innerHeight && right > 0 && left < innerWidth;
  });
}

/** The art already painted in these rows; warming it again only duplicates requests. */
function rowImageUrls(rows: readonly HTMLElement[]): Set<string> {
  const urls = new Set<string>();
  for (const row of rows) {
    for (const image of row.querySelectorAll<HTMLImageElement>("img")) {
      const src = image.getAttribute("src");
      if (src) urls.add(src);
    }
  }
  return urls;
}

/**
 * Hold the preview warm-up until the card rows have painted and the browser is
 * idle, so opening a deck or precon never competes with its first hover or menu.
 */
export function scheduleDeckPreviewWarmup(run: () => void): () => void {
  let cancelled = false;
  let frame = 0;
  let idle: number | ReturnType<typeof setTimeout> | undefined;
  let usedIdle = false;
  const start = () => {
    if (typeof requestIdleCallback === "function") {
      usedIdle = true;
      idle = requestIdleCallback(() => {
        if (!cancelled) run();
      });
      return;
    }
    idle = setTimeout(() => {
      if (!cancelled) run();
    }, 1);
  };
  frame = requestAnimationFrame(() => {
    frame = requestAnimationFrame(start);
  });
  return () => {
    cancelled = true;
    cancelAnimationFrame(frame);
    if (idle === undefined) return;
    if (usedIdle && typeof cancelIdleCallback === "function") cancelIdleCallback(idle as number);
    else clearTimeout(idle);
  };
}

/**
 * Fetch the preview payloads in bounded idle batches and fill the same hover
 * cache the single-card path uses, so a later hover paints without a request.
 * A missing payload is skipped and keeps the hover fallback.
 */
export async function loadDeckPreviewBatch(
  printingIds: readonly string[],
  cache: Map<string, Variant[]>,
  signal?: AbortSignal,
  onBatch?: (requestedPrintingIds: readonly string[]) => void,
  inFlight?: Map<string, Promise<void>>,
): Promise<Variant[]> {
  const loaded: Variant[] = [];
  for (let start = 0; start < printingIds.length; start += DECK_PREVIEW_BATCH_SIZE) {
    if (signal?.aborted) break;
    let ids = printingIds.slice(start, start + DECK_PREVIEW_BATCH_SIZE).filter((id) => !cache.has(id));
    const waiting = inFlight ? ids.filter((id) => inFlight.has(id)) : [];
    if (waiting.length > 0) {
      await Promise.all(waiting.map((id) => inFlight!.get(id)));
      if (signal?.aborted) break;
      const cached = waiting.filter((id) => cache.has(id));
      for (const id of cached) loaded.push(...cache.get(id)!);
      if (cached.length > 0) onBatch?.(cached);
      ids = ids.filter((id) => !cache.has(id));
    }
    if (ids.length > 0) {
      let releaseBatch = () => {};
      const batchDone = new Promise<void>((resolve) => {
        releaseBatch = resolve;
      });
      for (const id of ids) inFlight?.set(id, batchDone);
      try {
        const batch = await readPrintingPreviewBatch(ids, signal);
        if (signal?.aborted) break;
        for (const [printingId, candidates] of batch) {
          cache.set(printingId, candidates);
          loaded.push(...candidates);
        }
        onBatch?.(ids);
      } finally {
        for (const id of ids) {
          if (inFlight?.get(id) === batchDone) inFlight.delete(id);
        }
        releaseBatch();
      }
    }
    if (start + DECK_PREVIEW_BATCH_SIZE < printingIds.length) await nextDeckImageIdle();
  }
  return loaded;
}

/**
 * The saved deck's and the Explore precon's shared hover preview: one cache and
 * one in-flight map per view, plus an idle warm-up that fills both the payload
 * cache and the browser image cache after the rows are interactive.
 */
export function useDeckHoverPreview({
  entries,
  factsByEntry,
  warmupKey,
  unavailableMessage = (error: Error) => error.message,
  sharedCache,
}: {
  entries: DeckEntry[] | undefined;
  factsByEntry: ReadonlyMap<string, DeckEntryFacts>;
  /** One key per deck/version; a new key restarts the warm-up and readiness. */
  warmupKey: string | null;
  /** The hover fallback text for a failed load; undefined keeps the generic placeholder. */
  unavailableMessage?: (error: Error) => string | undefined;
  sharedCache?: Map<string, Variant[]>;
}) {
  const [preview, setPreview] = useState<DeckHoverPreviewState | null>(null);
  // The loaded exact printings, readable by stack cards so their flip arrow and
  // back-face image need no request of their own.
  const [variants, setVariants] = useState<ReadonlyMap<string, Variant>>(
    () => new Map([...(sharedCache ?? [])].map(([printingId, candidates]) => [printingId, candidates[0]!])),
  );
  // The key whose idle batch has finished, so a visible preview may fall back to
  // its own request only after the warm-up had its turn.
  const [warmupDoneKey, setWarmupDoneKey] = useState<string | null>(null);
  const cache = useRef(sharedCache ?? new Map<string, Variant[]>());
  const requests = useRef(new Map<string, Promise<Variant[]>>());
  // One payload request per printing, whether it is a hover or part of a batch on its way.
  const inFlightPrintings = useRef(new Map<string, Promise<void>>());
  const batchWarmup = useRef<{ key: string; signature: string; controller: AbortController } | null>(null);
  const imageBudget = useRef({ key: warmupKey, backs: new Set<string>(), alternates: new Set<string>() });
  const requestRef = useRef(0);
  // A caller's inline fallback text must not change the hover callback identity
  // (and restart the saved deck's preview effect on every render).
  const unavailableMessageRef = useRef(unavailableMessage);
  unavailableMessageRef.current = unavailableMessage;
  const previewWarmupReady = Boolean(warmupKey && warmupDoneKey === warmupKey);

  // One payload per printing is enough for the face data every finish shares.
  const publishVariants = useCallback(() => {
    setVariants(new Map([...cache.current].map(([printingId, candidates]) => [printingId, candidates[0]!])));
  }, []);

  const loadPreviewVariant = useCallback(
    (printingId: string, finish?: Finish): Promise<Variant> => {
      const cached = cache.current.get(printingId);
      const select = (variants: Variant[]) =>
        (variants.find((candidate) => finish !== undefined && candidate.finish === finish) ?? variants[0])!;
      if (cached) return Promise.resolve(select(cached));
      let request = requests.current.get(printingId);
      if (!request) {
        const fetchAlone = (): Promise<Variant[]> =>
          readApiJson(`/api/cards/printings${buildApiQuery({ printingId, scope: "printing", currency: "USD" })}`)
            .then(requireBrowserResult)
            .then((result) => {
              const candidates = result.variants.filter((variant) => variant.printingId === printingId);
              if (!candidates.length) throw new Error("The exact printing is unavailable from the local catalog.");
              cache.current.set(printingId, candidates);
              publishVariants();
              return candidates;
            });
        // Wait for a batch already carrying this printing; ask alone only if it fails or omits it.
        const load = (): Promise<Variant[]> => {
          const fromBatch = cache.current.get(printingId);
          return fromBatch ? Promise.resolve(fromBatch) : fetchAlone();
        };
        const batch = inFlightPrintings.current.get(printingId);
        let tracked: Promise<void>;
        let created: Promise<Variant[]>;
        created = (batch ? batch.then(load, load) : load()).finally(() => {
          if (requests.current.get(printingId) === created) requests.current.delete(printingId);
          if (inFlightPrintings.current.get(printingId) === tracked) inFlightPrintings.current.delete(printingId);
        });
        tracked = created.then(
          () => undefined,
          () => undefined,
        );
        requests.current.set(printingId, created);
        // Let a batch starting later reuse this hover request instead of asking for the same printing.
        inFlightPrintings.current.set(printingId, tracked);
        request = created;
      }
      return request.then(select);
    },
    [publishVariants],
  );

  const showHoverPreview = useCallback(
    (entry: DeckEntry, facts?: DeckEntryFacts, prioritizeArt = true) => {
      const target = deckPreviewTarget(entry, facts);
      const request = ++requestRef.current;
      if (!target) {
        setPreview({
          entryId: entry.entryId,
          state: "unavailable",
          message: "No sourced printing preview is available for this card.",
        });
        return;
      }
      const showVariant = (variant: Variant) => {
        if (prioritizeArt) {
          const image = variant.images.find(
            ({ normalUri, smallUri }) => normalUri.state === "known" || smallUri.state === "known",
          );
          if (image) {
            preload(
              localImageSource(
                variant.printingId,
                image.faceIndex,
                image.normalUri.state === "known" ? "normal" : "small",
              ),
              { as: "image", fetchPriority: "high" },
            );
          }
        }
        setPreview({ entryId: entry.entryId, state: "ready", variant });
      };
      const cached = cache.current.get(target.printingId);
      if (cached) {
        const variant =
          cached.find((candidate) => target.finish !== undefined && candidate.finish === target.finish) ?? cached[0]!;
        showVariant(variant);
        return;
      }
      setPreview({ entryId: entry.entryId, state: "loading" });
      void loadPreviewVariant(target.printingId, target.finish)
        .then((variant) => {
          if (request === requestRef.current) showVariant(variant);
        })
        .catch((error) => {
          if (request === requestRef.current) {
            const message = unavailableMessageRef.current(error as Error);
            setPreview({ entryId: entry.entryId, state: "unavailable", ...(message ? { message } : {}) });
          }
        });
    },
    [loadPreviewVariant],
  );

  const hasCachedPreview = useCallback((printingId: string) => cache.current.has(printingId), []);

  // The warm-up depends on what it would fetch, not on array/Map identity: a facts refresh with equal entries must not abort it (#1769).
  const warmupSignature = useMemo(
    () =>
      (entries ?? NO_ENTRIES)
        .map((entry) => {
          const facts = factsByEntry.get(entry.entryId);
          const art = facts?.art;
          return `${entry.entryId}:${deckPreviewTarget(entry, facts)?.printingId ?? ""}:${art?.state === "known" ? `${art.printingId}/${art.faceIndex}` : ""}`;
        })
        .join("|"),
    [entries, factsByEntry],
  );
  const previewSignature = useMemo(
    () =>
      (entries ?? NO_ENTRIES)
        .map(
          (entry) => `${entry.entryId}:${deckPreviewTarget(entry, factsByEntry.get(entry.entryId))?.printingId ?? ""}`,
        )
        .join("|"),
    [entries, factsByEntry],
  );

  // Preload every unique printing's preview payload after the rows are
  // interactive: one bounded batched request walks them during idle slices,
  // visible rows first, filling the same hover cache a hover reads. As soon as
  // the visible rows' payloads are in, their backs and alternate art warm while
  // the rest of the deck's payloads keep arriving.
  useEffect(() => {
    const list = entries ?? NO_ENTRIES;
    if (!warmupKey) {
      batchWarmup.current?.controller.abort();
      batchWarmup.current = null;
      return;
    }
    let batchOwner = batchWarmup.current;
    if (!batchOwner || batchOwner.key !== warmupKey || batchOwner.signature !== previewSignature) {
      batchOwner?.controller.abort();
      batchOwner = { key: warmupKey, signature: previewSignature, controller: new AbortController() };
      batchWarmup.current = batchOwner;
    }
    const batchSignal = batchOwner.controller.signal;
    if (imageBudget.current.key !== warmupKey) {
      imageBudget.current = { key: warmupKey, backs: new Set(), alternates: new Set() };
    }
    const { backs, alternates } = imageBudget.current;
    const targets = new Map<string, string>();
    for (const entry of list) {
      const target = deckPreviewTarget(entry, factsByEntry.get(entry.entryId));
      if (target) targets.set(entry.entryId, target.printingId);
    }
    const controller = new AbortController();
    const { signal } = controller;
    // Once facts land the rows carry their art. Warm the first screen's normal-size
    // fronts at high priority before the idle backs/alternates, and leave the art
    // already painted in those rows to the browser.
    const firstScreen = visibleDeckRows();
    const inViewNow = rowImageUrls(firstScreen);
    const frontUrls: string[] = [];
    for (const row of firstScreen) {
      const art = factsByEntry.get(row.dataset.entryId ?? "")?.art;
      if (art?.state === "known") {
        const url = localImageSource(art.printingId, art.faceIndex, "normal");
        if (!inViewNow.has(url)) frontUrls.push(url);
      }
    }
    void preloadDeckFronts(frontUrls, signal).catch(() => undefined);
    const frontFrame = requestAnimationFrame(() => {
      for (const row of visibleDeckRows()) {
        const image = row.querySelector<HTMLImageElement>(".deck-entry-thumbnail img, img.card-stack-face");
        if (image && !image.complete) {
          image.fetchPriority = "high";
          image.loading = "eager";
        }
      }
    });
    const backBatches: Promise<void>[] = [];
    const warmVisibleBacks = (rows: HTMLElement[]) => {
      const urls: string[] = [];
      for (const row of rows) {
        const target = targets.get(row.dataset.entryId!);
        const url = target && preferredDeckBackSource(cache.current.get(target)?.[0]);
        if (url) urls.push(url);
      }
      return preloadDeckImages(urls, backs, signal, "back", 0, rowImageUrls(rows));
    };
    const cancelWarmup = scheduleDeckPreviewWarmup(() => {
      const visible = visibleDeckRows();
      // The cache may already hold these printings from a hover or an earlier run.
      backBatches.push(warmVisibleBacks(visible));
      const orderedTargets = new Set<string>();
      const visibleTargets = new Set<string>();
      for (const row of visible) {
        const target = targets.get(row.dataset.entryId!);
        if (target) {
          orderedTargets.add(target);
          visibleTargets.add(target);
        }
      }
      for (const target of targets.values()) orderedTargets.add(target);
      const requestedTargets = new Set<string>();
      let resolveVisible = () => {};
      const visibleReady = new Promise<void>((resolve) => {
        resolveVisible = resolve;
      });
      const releaseVisible = () => {
        if (
          visibleTargets.size === 0 ||
          [...visibleTargets].every((printingId) => cache.current.has(printingId) || requestedTargets.has(printingId))
        )
          resolveVisible();
      };
      releaseVisible();
      const batch = loadDeckPreviewBatch(
        [...orderedTargets],
        cache.current,
        batchSignal,
        (requested) => {
          for (const printingId of requested) requestedTargets.add(printingId);
          publishVariants();
          backBatches.push(warmVisibleBacks(visibleDeckRows()));
          releaseVisible();
        },
        inFlightPrintings.current,
      )
        .catch(() => undefined)
        .then(() => releaseVisible());
      void (async () => {
        await Promise.race([visibleReady, batch]);
        if (signal.aborted) return;
        setWarmupDoneKey(warmupKey);
        await Promise.all(backBatches);
        if (signal.aborted) return;
        let queued = false;
        let viewportChanged = false;
        let scrollTimer: ReturnType<typeof setTimeout> | undefined;
        const warmViewport = (urgent = false) => {
          if (signal.aborted) return;
          if (queued) {
            viewportChanged = true;
            return;
          }
          queued = true;
          requestAnimationFrame(() => {
            if (signal.aborted) return;
            const rows = visibleDeckRows();
            const inView = rowImageUrls(rows);
            const urls =
              alternates.size >= DECK_ALTERNATE_WARMUP_LIMIT
                ? []
                : rows.map(
                    (row) => row.querySelector<HTMLImageElement>("[data-deck-alternate]")?.dataset.deckAlternate ?? "",
                  );
            const warmViewportArt = async () => {
              if (urgent) {
                // The four rows a hover is most likely to hit paint before the
                // backs; the remaining alternate sizes still follow the backs.
                await preloadDeckImages(urls.slice(0, 4), alternates, signal, "alternate", 4, inView);
                if (signal.aborted) return;
                await warmVisibleBacks(rows);
                if (signal.aborted) return;
                await preloadDeckImages(urls.slice(4), alternates, signal, "alternate", 0, inView);
                return;
              }
              await warmVisibleBacks(rows);
              await preloadDeckImages(urls, alternates, signal, "alternate", 0, inView);
            };
            void warmViewportArt()
              .catch(() => undefined)
              .finally(() => {
                queued = false;
                if (viewportChanged) {
                  viewportChanged = false;
                  warmViewport(urgent);
                }
              });
          });
        };
        // Wait for a jump or smooth scroll to settle so the budget warms the
        // viewport it lands on, not every row it passes on the way there. The
        // landed rows go first and at high priority, like a hover would.
        const scheduleViewportWarm = () => {
          if (signal.aborted) return;
          clearTimeout(scrollTimer);
          scrollTimer = setTimeout(() => warmViewport(true), 120);
        };
        window.addEventListener("scroll", scheduleViewportWarm, { capture: true, passive: true, signal });
        warmViewport();
        signal.addEventListener("abort", () => clearTimeout(scrollTimer), { once: true });
      })().catch(() => undefined);
    });
    return () => {
      controller.abort();
      cancelAnimationFrame(frontFrame);
      cancelWarmup();
    };
  }, [warmupSignature, previewSignature, publishVariants, warmupKey]);

  useEffect(
    () => () => {
      batchWarmup.current?.controller.abort();
      batchWarmup.current = null;
    },
    [],
  );

  // A saved deck and an Explore precon both open on their commander. A save
  // replaces the entry list, not the card in the preview, so keep the user's
  // choice until that card leaves the list and default only when it does.
  const list = entries ?? NO_ENTRIES;
  const previewEntry = list.find((entry) => entry.entryId === preview?.entryId) ?? defaultDeckPreviewEntry(list);
  const previewFacts = previewEntry && factsByEntry.get(previewEntry.entryId);
  const previewPrintingId = previewEntry && deckPreviewTarget(previewEntry, previewFacts)?.printingId;
  const previewCached = Boolean(previewPrintingId && variants.has(previewPrintingId));
  useEffect(() => {
    if (!previewEntry) {
      setPreview({ entryId: "", state: "unavailable", message: "No card is set in this deck yet." });
      return;
    }
    if (previewPrintingId && requests.current.has(previewPrintingId)) return;
    // Show the chosen preview at once when the idle batch already has it. Until
    // then it keeps the loading state; a hover still loads its own card.
    if (!previewPrintingId || previewCached || previewWarmupReady) {
      showHoverPreview(previewEntry, previewFacts, false);
      return;
    }
    setPreview({ entryId: previewEntry.entryId, state: "loading" });
  }, [previewEntry, previewFacts, previewPrintingId, previewCached, previewWarmupReady, showHoverPreview]);

  return { hasCachedPreview, loadPreviewVariant, preview, previewWarmupReady, setPreview, showHoverPreview, variants };
}
