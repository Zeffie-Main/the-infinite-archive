import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { parentPort, workerData } from "node:worker_threads";
import type { ResolvedDeck } from "../../../../packages/deck-kit/lib/deck.mjs";
import { drawConsistency } from "../../../../packages/deck-kit/lib/hand-odds.mjs";

export interface DrawWorkerData {
  deck: ResolvedDeck;
  propertiesFile: string;
}

export interface DrawWorkerResult {
  metrics: ReturnType<typeof drawConsistency>;
  cardPropertiesSha256?: string;
}

async function calculate({ deck, propertiesFile }: DrawWorkerData): Promise<DrawWorkerResult> {
  // A missing or invalid optional review leaves the land-only figures available.
  const bytes = await readFile(propertiesFile).catch(() => null);
  if (bytes) {
    let metrics: DrawWorkerResult["metrics"];
    try {
      metrics = drawConsistency(deck, JSON.parse(bytes.toString("utf8")));
    } catch {
      return { metrics: drawConsistency(deck) };
    }
    return {
      metrics,
      ...(metrics?.rampByTurnThree === undefined
        ? {}
        : { cardPropertiesSha256: `sha256:${createHash("sha256").update(bytes).digest("hex")}` }),
    };
  }
  return { metrics: drawConsistency(deck) };
}

parentPort?.postMessage(await calculate(workerData as DrawWorkerData));
