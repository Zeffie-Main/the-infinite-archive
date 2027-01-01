export class RegisteredDeckError extends Error {
  constructor(
    message: string,
    readonly code:
      | "deck-not-found"
      | "version-not-found"
      | "already-registered"
      | "not-registered"
      | "collection-unavailable"
      | "invalid-copy"
      | "unmatched-copies"
      | "stale-collection"
      | "stale-copy-count"
      | "stale-registration"
      | "stale-deck"
      | "active-registration"
      | "collection-not-empty"
      | "invalid-destination",
  ) {
    super(message);
    this.name = "RegisteredDeckError";
  }
}
