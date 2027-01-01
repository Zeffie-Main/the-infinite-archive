import { z } from "zod";
import { deckBoardSchema, type DeckDocument } from "./decks.js";
import { deckIdSchema, deckVersionIdSchema } from "./values.js";

export const deckTextDestinationSchema = z.enum(["manabox", "moxfield", "arena", "mtgo", "plain-text"]);
export type DeckTextDestination = z.infer<typeof deckTextDestinationSchema>;
export const deckTextDestinationLabels: Record<DeckTextDestination, string> = {
  manabox: "Collection app",
  moxfield: "Moxfield",
  arena: "MTG Arena",
  mtgo: "Magic Online",
  "plain-text": "Plain text",
};
export const deckTextExportQuerySchema = z
  .object({
    destination: deckTextDestinationSchema,
    expectedActiveVersionId: deckVersionIdSchema,
    includePrintings: z.enum(["true", "false"]).transform((value) => value === "true"),
  })
  .strict();
export const deckTextExportLossSchema = z
  .object({
    code: z.enum(["printing-choices", "commander-placement", "omitted-board"]),
    detail: z.string().min(1).max(500),
  })
  .strict();
const binding = {
  deckId: deckIdSchema,
  versionId: deckVersionIdSchema,
  destination: deckTextDestinationSchema,
  includePrintings: z.boolean(),
};
export const deckTextExportPreviewSchema = z.discriminatedUnion("state", [
  z
    .object({
      ...binding,
      state: z.literal("available"),
      content: z.string().min(1).max(6_000_000),
      filename: z
        .string()
        .regex(/^[\p{L}\p{N}-]+(?: [\p{L}\p{N}-]+)*\.txt$/u)
        .max(160),
      exportedQuantity: z.number().int().min(0).max(100_000_000),
      losses: z.array(deckTextExportLossSchema).max(8),
      evidence: z.enum(["local-manabox-codec", "documented-names-only", "human-readable"]),
    })
    .strict(),
  z.object({ ...binding, state: z.literal("unavailable"), detail: z.string().min(1).max(1000) }).strict(),
]);
export type DeckTextExportPreview = z.infer<typeof deckTextExportPreviewSchema>;

/** File-name stem for a single deck or binder download: the name, made safe, never a vendor label. */
export function exportFileBase(name: string, fallback: string): string {
  const base =
    Array.from(
      name
        .normalize("NFC")
        .trim()
        .replace(/[^\p{L}\p{N}-]+/gu, " ")
        .replace(/^[ -]+|[ -]+$/g, ""),
    )
      .slice(0, 50)
      .join("")
      .replace(/[ -]+$/, "") || fallback;
  // Windows rejects device names such as CON.txt.
  return /^(con|prn|aux|nul|com\d|lpt\d)$/iu.test(base) ? `${base} file` : base;
}

export function deckTextExportFilename(title: string): string {
  return `${exportFileBase(title, "deck")}.txt`;
}

// Vendor names-only output deliberately avoids unverified section/printing grammar.
// Plain text is a human-readable sectioned list, not an interchangeable backup.
export function renderDeckNamesText(document: DeckDocument, destination: Exclude<DeckTextDestination, "manabox">) {
  const sectioned = destination === "plain-text";
  const entries = document.version.entries.filter(
    (entry) => sectioned || ["commander", "mainboard"].includes(entry.board),
  );
  if (entries.some((entry) => entry.identity.state !== "known"))
    throw new Error("Resolve every exported card identity before exporting this list.");
  if (entries.some((entry) => /[\u0000-\u001f\u007f\u2028\u2029]/u.test(entry.name)))
    throw new Error("A card name cannot be represented on one text row.");
  if (!sectioned && entries.length === 0) throw new Error("There are no playable cards to export.");
  const losses: z.infer<typeof deckTextExportLossSchema>[] = [];
  const locked = entries.filter((entry) => entry.printing.state === "printing");
  if (locked.length)
    losses.push({
      code: "printing-choices",
      detail: `Printing locks and finish constraints are omitted for ${locked.length} card ${locked.length === 1 ? "row" : "rows"}; only names and quantities are exported.`,
    });
  if (!sectioned) {
    const commanders = entries.filter((entry) => entry.board === "commander");
    if (commanders.length)
      losses.push({
        code: "commander-placement",
        detail: "Commander cards are included in the flat list. Assign the commander again in the destination.",
      });
    for (const board of deckBoardSchema.options.filter((board) => !["commander", "mainboard"].includes(board))) {
      const omitted = document.version.entries.filter((entry) => entry.board === board);
      if (omitted.length)
        losses.push({
          code: "omitted-board",
          detail: `${board}: ${omitted.reduce((sum, entry) => sum + entry.quantity, 0)} copies in ${omitted.length} ${omitted.length === 1 ? "row is" : "rows are"} omitted from this playable-card list.`,
        });
    }
  }
  const row = (entry: DeckDocument["version"]["entries"][number]) => `${entry.quantity} ${entry.name}`;
  const lines = sectioned
    ? deckBoardSchema.options.flatMap((board) => {
        const rows = entries.filter((entry) => entry.board === board);
        return rows.length ? [`// ${board.toUpperCase()}`, ...rows.map(row), ""] : [];
      })
    : entries.map(row);
  return {
    content: `${lines.join("\n").trimEnd()}\n`,
    losses,
    exportedQuantity: entries.reduce((sum, entry) => sum + entry.quantity, 0),
  };
}
