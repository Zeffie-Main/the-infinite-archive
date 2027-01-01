import { type MessagePort, parentPort, workerData } from "node:worker_threads";
import {
  compareDeckBuildability,
  type DeckBuildabilityInput,
  type DeckBuildabilityResult,
  deckBuildabilityInputSchema,
} from "@mtg-tool/shared";

/**
 * Upper bound for the serialized comparison result. Each candidate carries its
 * full lot evidence, so the result grows with deck entries x matching lots.
 * Measured against a ~9,400-card collection: 83 entries 6.0 MiB, 97 entries
 * 7.05 MiB, in about 0.3 s end to end. Sixteen MiB leaves about 2x headroom for
 * larger decks while still bounding the worker-to-main payload; anything larger
 * returns the explicit `comparison-too-large` state. A leaner result shape
 * belongs with the comparison UX rework, not this bound.
 */
export const COMPARISON_MAX_RESULT_BYTES = 16 * 1024 * 1024;

function tooLargeResult(input: Readonly<DeckBuildabilityInput>): DeckBuildabilityResult {
  return {
    state: "unavailable",
    reason: "comparison-too-large",
    deckId: input.deckId,
    versionId: input.versionId,
  };
}

function encode(value: unknown): string {
  const json = JSON.stringify(value);
  if (json === undefined) throw new Error("Comparison result could not be encoded");
  return json;
}

function fitsResultBudget(json: string): boolean {
  return Buffer.byteLength(json, "utf8") <= COMPARISON_MAX_RESULT_BYTES;
}

export function encodeComparisonResult(input: Readonly<DeckBuildabilityInput>, result: DeckBuildabilityResult): string {
  const json = encode(result);
  if (fitsResultBudget(json)) return json;
  return encode(tooLargeResult(input));
}

/** The pair shares one result budget, so it degrades together instead of returning half an answer. */
export function encodeComparisonPair(
  input: Readonly<DeckBuildabilityInput>,
  exact: DeckBuildabilityResult,
  relaxed: DeckBuildabilityResult,
): string {
  const json = encode([exact, relaxed]);
  if (fitsResultBudget(json)) return json;
  return encode([tooLargeResult(input), tooLargeResult(input)]);
}

interface ComparisonRequest {
  readonly id: number;
  readonly input: unknown;
  readonly pair: boolean;
}

function readRequest(value: unknown): ComparisonRequest | null {
  if (typeof value !== "object" || value === null) return null;
  if (!("id" in value) || typeof value.id !== "number" || !Number.isSafeInteger(value.id)) return null;
  if (!("input" in value)) return null;
  return { id: value.id, input: value.input, pair: "pair" in value && value.pair === true };
}

function runComparisonWorker(port: MessagePort): void {
  port.on("message", (message) => {
    const request = readRequest(message);
    // Without an id there is no request to answer; the runner ignores stray replies.
    if (request === null) return;

    const parsed = deckBuildabilityInputSchema.safeParse(request.input);
    if (!parsed.success) {
      port.postMessage({ id: request.id, kind: "error" });
      return;
    }

    const input: Readonly<DeckBuildabilityInput> = parsed.data;
    try {
      if (request.pair) {
        const exact = compareDeckBuildability({
          ...input,
          options: { ...input.options, useSpecifiedVersions: true },
        });
        const relaxed = compareDeckBuildability({
          ...input,
          options: { ...input.options, useSpecifiedVersions: false },
        });
        port.postMessage({ id: request.id, kind: "result", json: encodeComparisonPair(input, exact, relaxed) });
        return;
      }
      const result = compareDeckBuildability(input);
      port.postMessage({ id: request.id, kind: "result", json: encodeComparisonResult(input, result) });
    } catch {
      port.postMessage({ id: request.id, kind: "error" });
    }
  });
}

// Only the runner's own worker listens; another worker thread importing this module (a test pool) must not.
const entry: unknown = workerData;
if (
  parentPort !== null &&
  typeof entry === "object" &&
  entry !== null &&
  "entry" in entry &&
  entry.entry === import.meta.url
)
  runComparisonWorker(parentPort);
