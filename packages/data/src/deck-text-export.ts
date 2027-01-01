import {
  deckTextExportFilename,
  deckTextExportPreviewSchema,
  renderDeckNamesText,
  type DeckDocument,
  type DeckTextDestination,
  type DeckTextExportPreview,
} from "@mtg-tool/shared";
import type { DatabaseConnection } from "./database.js";
import { exportManaBoxDeckText } from "./deck-file-import.js";

export function previewDeckTextExport(
  connection: DatabaseConnection,
  document: DeckDocument,
  options: { destination: DeckTextDestination; includePrintings: boolean },
): DeckTextExportPreview {
  const binding = {
    deckId: document.deckId,
    versionId: document.version.versionId,
    destination: options.destination,
    includePrintings: options.includePrintings,
  };
  try {
    if (options.destination !== "manabox" && options.includePrintings)
      throw new Error(
        "Exact printing and finish syntax is not supported for this destination. Choose names only or use the exact-printing text export.",
      );
    const rendered =
      options.destination === "manabox"
        ? {
            content: exportManaBoxDeckText(connection, document, options),
            exportedQuantity: document.version.entries.reduce((sum, entry) => sum + entry.quantity, 0),
            losses:
              options.includePrintings || !document.version.entries.some((entry) => entry.printing.state === "printing")
                ? []
                : [
                    {
                      code: "printing-choices",
                      detail:
                        "Exact printing choices and their finish constraints are omitted; only names, quantities and supported boards are exported.",
                    },
                  ],
          }
        : renderDeckNamesText(document, options.destination);
    return deckTextExportPreviewSchema.parse({
      ...binding,
      state: "available",
      ...rendered,
      filename: deckTextExportFilename(document.version.title),
      evidence:
        options.destination === "manabox"
          ? "local-manabox-codec"
          : options.destination === "plain-text"
            ? "human-readable"
            : "documented-names-only",
    });
  } catch (error) {
    return deckTextExportPreviewSchema.parse({
      ...binding,
      state: "unavailable",
      detail: error instanceof Error ? error.message : "Text export is unavailable.",
    });
  }
}
