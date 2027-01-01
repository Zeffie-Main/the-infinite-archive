import { type DeckPrintingOption, deckPrintingOptionsResponseSchema, type Finish } from "@mtg-tool/shared";
import { parseWire, readApiJson } from "../api/client.js";

export const printingBatchSize = 60;

/** The eligible paper choices, or every digital one when the card has no paper choice, plus the current printing. */
export function assignablePrintingOptions(variants: DeckPrintingOption[], currentPrintingId?: string) {
  const listed = variants.filter((option) => option.finish !== null);
  const hasPaper = listed.some((option) => option.eligible);
  return listed.filter((option) => !hasPaper || option.eligible || option.printingId === currentPrintingId);
}

export async function readAssignablePrintingOptions(path: string, signal: AbortSignal) {
  const body = await readApiJson(path, { signal });
  return assignablePrintingOptions(parseWire(deckPrintingOptionsResponseSchema, body).variants);
}

export function readDeckPrintingOptions(
  oracleId: string,
  currentPrintingId: string | undefined,
  currentFinish: Finish | undefined,
  signal: AbortSignal,
) {
  const search = new URLSearchParams({ oracleId });
  if (currentPrintingId && currentFinish) {
    search.set("currentPrintingId", currentPrintingId);
    search.set("currentFinish", currentFinish);
  }
  return readAssignablePrintingOptions(`/api/cards/printing-picker?${search}`, signal);
}
