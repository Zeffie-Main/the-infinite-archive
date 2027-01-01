/** A deck write or apply refused because what the caller reviewed or read is no longer current. */
export class DeckConflictError extends Error {
  readonly code = "deck-conflict";
  constructor(message: string) {
    super(message);
    this.name = "DeckConflictError";
  }
}
