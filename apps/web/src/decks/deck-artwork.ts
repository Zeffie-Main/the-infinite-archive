import {
  deckArtOptionsResponseSchema,
  deckEntryCatalogFactsResponseSchema,
  normalizeCatalogName,
  type DeckDocument,
  printingArtVariantsResponseSchema,
} from "@mtg-tool/shared";
import { buildApiQuery, parseWire, readApiJson } from "../api/client.js";

// Local presentation metadata (localStorage), not a wire contract.
export type ArtRef = { printingId: string; faceIndex: number };
export type ArtOption = ArtRef & {
  canonicalName: string;
  setCode: string;
  collectorNumber: string;
  language: string;
  /** True only when the exact face has a cached small scan; the grid falls back to normal. */
  smallImage?: boolean;
};
export const deckArtKey = (deckId: string) => `mtg-tool.deck-art.v1.${deckId}`;

export function findDeckArtOption(options: ArtOption[], ref: ArtRef): ArtOption | undefined {
  return options.find((candidate) => candidate.printingId === ref.printingId && candidate.faceIndex === ref.faceIndex);
}

/** One batched read for every exact in-deck printing face the editor can save. */
export async function fetchDeckArtOptions(deckId: string, versionId: string): Promise<ArtOption[]> {
  const body = parseWire(
    deckArtOptionsResponseSchema,
    await readApiJson(`/api/decks/${encodeURIComponent(deckId)}/versions/${encodeURIComponent(versionId)}/art-options`),
  );
  return body.options;
}

// Chooses the artwork for the presentation dialog using server-persisted
// artwork first, then the legacy local-storage value, then the deterministic
// first exact in-deck face. A server artwork reference no longer present in the
// current exact-printing options falls through to the first in-deck face rather
// than borrowing another printing.
export function resolvePresentationSelection(
  options: ArtOption[],
  serverArtwork: ArtRef | null | undefined,
  legacyArtwork: ArtRef | null | undefined,
): ArtOption | null {
  if (serverArtwork) return findDeckArtOption(options, serverArtwork) ?? options[0] ?? null;
  if (legacyArtwork) return findDeckArtOption(options, legacyArtwork) ?? options[0] ?? null;
  return options[0] ?? null;
}

/** Type line of each exact in-deck printing from the saved version's entry facts. */
export async function fetchDeckEntryTypeLines(
  deckId: string,
  versionId: string,
  entries: readonly DeckDocument["version"]["entries"][number][],
): Promise<Map<string, string | null>> {
  const typeLines = new Map<string, string | null>();
  try {
    const body = parseWire(
      deckEntryCatalogFactsResponseSchema,
      await readApiJson(`/api/decks/${encodeURIComponent(deckId)}/versions/${encodeURIComponent(versionId)}/facts`),
    );
    const factByEntry = new Map(body.facts.map((fact) => [fact.entryId, fact] as const));
    for (const entry of entries) {
      if (entry.printing.state !== "printing") continue;
      const fact = factByEntry.get(entry.entryId);
      typeLines.set(
        entry.printing.printingId,
        fact?.type.state === "known" && typeof fact.type.value === "string" ? fact.type.value : null,
      );
    }
  } catch {
    /* Missing entry facts leave the normal crop for a chosen picture. */
  }
  return typeLines;
}

export async function fetchArtOptions(printingId: string): Promise<ArtOption[]> {
  const body = parseWire(
    printingArtVariantsResponseSchema,
    await readApiJson(`/api/cards/printings${buildApiQuery({ printingId, scope: "printing" })}`),
  );
  const result: ArtOption[] = [];
  const seen = new Set<string>();
  for (const variant of body.variants)
    for (const image of variant.images) {
      const key = `${variant.printingId}:${image.faceIndex}`;
      if (image.normalUri.state !== "known" || seen.has(key)) continue;
      seen.add(key);
      result.push({
        printingId: variant.printingId,
        faceIndex: image.faceIndex,
        canonicalName: variant.canonicalName,
        setCode: variant.setCode,
        collectorNumber: variant.collectorNumber,
        language: variant.language,
      });
    }
  return result;
}

export function exactDeckArtPrintingIds(document: DeckDocument): string[] {
  return [
    ...new Set(
      document.version.entries.flatMap((entry) =>
        entry.printing.state === "printing" ? [entry.printing.printingId] : [],
      ),
    ),
  ];
}

// The artwork chooser searches ONLY the already eligible D079 exact in-deck
// choices by the displayed/canonical card name: trimmed, case- and
// accent-insensitive, and purely a filter over the existing set. It never
// searches the catalog, reads collection ownership, infers an unlocked
// printing, or issues a request, so it cannot add, remove, or re-resolve an
// option.
export function filterDeckArtOptions(options: ArtOption[], query: string): ArtOption[] {
  const needle = normalizeCatalogName(query);
  if (!needle) return options;
  return options.filter((option) => normalizeCatalogName(option.canonicalName).includes(needle));
}

// Truthful no-match copy: it reports only that the entered name is not in this
// deck. It must never claim the card does not exist in the catalog. The query is
// interpolated as text so React escapes whatever the user typed.
export function deckArtNoMatchMessage(query: string): string {
  return `The card “${query.trim()}” is not present in this deck. Enter the name of a card in this deck, or clear the search to choose from the existing printings.`;
}

export function isDeckArtOptionSelected(option: ArtOption, selected: ArtOption | null): boolean {
  return Boolean(selected && selected.printingId === option.printingId && selected.faceIndex === option.faceIndex);
}
