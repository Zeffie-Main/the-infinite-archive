import { buildApiQuery, readApiJson } from "../api/client.js";
import type { Variant } from "../shared/types.js";
import { requireBrowserResult } from "./printing-wire.js";

type PrintingPreviewBatchItem = { printingId: string; result: unknown };

/** One `/api/cards/printings?printingIds=` batch, resolved per printing and ready for the variant cache. */
export async function readPrintingPreviewBatch(
  printingIds: readonly string[],
  signal?: AbortSignal,
): Promise<Map<string, Variant[]>> {
  const body = await readApiJson(
    `/api/cards/printings${buildApiQuery({ printingIds: printingIds.join(","), currency: "USD" })}`,
    { signal },
  );
  const printings = (body as { printings?: unknown } | null)?.printings;
  if (!Array.isArray(printings)) throw new Error("The local service returned an invalid preview batch.");
  const items: PrintingPreviewBatchItem[] = printings.map((item) => {
    const candidate = item as { printingId?: unknown; result?: unknown } | null;
    if (
      !candidate ||
      typeof candidate.printingId !== "string" ||
      typeof candidate.result !== "object" ||
      candidate.result === null
    ) {
      throw new Error("The local service returned an invalid preview batch.");
    }
    return { printingId: candidate.printingId, result: candidate.result };
  });
  const batch = new Map<string, Variant[]>();
  for (const item of items) {
    if (!printingIds.includes(item.printingId) || (item.result as { state?: unknown }).state !== "resolved") continue;
    const result = requireBrowserResult(item.result);
    const candidates = result.variants.filter((variant) => variant.printingId === item.printingId);
    if (candidates.length > 0) batch.set(item.printingId, candidates);
  }
  return batch;
}
