// Completion tracking for the app-wide catalog refresh. Kept free of React so the
// one transition that refreshes the visible collection is unit-testable on its own.

import type {
  CommanderDeckValidationState,
  DeckValidationSnapshotCard,
  DeckValidationSnapshotEntry,
  DeckValidationSnapshotResponse,
  OperationState,
} from "@mtg-tool/shared";

// A catalog refresh that just finished successfully is the only transition that
// should refresh the visible collection: running -> succeeded, exactly once.
export function shouldReloadCollectionAfterRefresh(previous: OperationState, next: OperationState): boolean {
  return previous === "running" && next === "succeeded";
}

export type RefreshCompletionTracker = {
  /**
   * A guarded start write was accepted with this state. The accepted run is owned
   * immediately, so the next status read is compared against the state the start
   * actually returned rather than the last polled state. Without this, a refresh
   * that is never observed in a running status read (start response `running`, the
   * first following status read already `succeeded`) would be compared as
   * idle -> succeeded and its one-time collection reload would be lost.
   */
  acceptStart(state: OperationState): void;
  /**
   * Records one observed status and reports whether it completes a run. Success is
   * reported exactly once, because the recorded state advances with every read.
   * Callers must not pass a stale response: an older read applied after a newer one
   * would move the tracked state backwards and turn the following `succeeded` read
   * into a second completion signal.
   */
  observe(state: OperationState): boolean;
  /** The state the tracker currently owns. */
  current(): OperationState;
};

export function createRefreshCompletionTracker(): RefreshCompletionTracker {
  let state: OperationState = "idle";
  return {
    acceptStart(next) {
      state = next;
    },
    observe(next) {
      const completed = shouldReloadCollectionAfterRefresh(state, next);
      state = next;
      return completed;
    },
    current() {
      return state;
    },
  };
}

// ---------------------------------------------------------------------------
// Saved-deck change notice
//
// A manual catalog refresh or rules update can change a saved deck's passive
// validation or banned-card status without editing the deck. The browser takes
// this read-only snapshot before the job and compares it with one taken after
// the job succeeds; a failed or cancelled job never reaches this comparison.
// ---------------------------------------------------------------------------

export type DeckValidationUpdate = "catalog" | "rules";

export function maintenanceUpdateLabel(update: DeckValidationUpdate): string {
  return update === "catalog" ? "Catalog refresh" : "Rules update";
}

const validationStateCopy: Record<CommanderDeckValidationState, string> = {
  "in-progress": "in progress",
  valid: "legal",
  invalid: "not legal",
  unknown: "unknown",
};

function cardChangeText(card: DeckValidationSnapshotCard, added: boolean): string {
  switch (card.status) {
    case "banned":
      return `${card.name} ${added ? "is newly banned" : "is no longer banned"}`;
    case "off-color":
      return `${card.name}'s color identity changed`;
    case "duplicate-name":
      return `${card.name}'s copy limit changed`;
    case "card-facts-missing":
      return added ? `${card.name} is no longer found` : `${card.name} was found again`;
  }
}

type DeckCheck = {
  /** Source facts are missing, so the deck cannot be judged fine. */
  unknown: boolean;
  /** State and issue identity; null when the whole snapshot is unavailable. */
  signature: string | null;
  cards: Map<string, DeckValidationSnapshotCard>;
};

function deckCheck(deck: DeckValidationSnapshotEntry): DeckCheck {
  if (deck.check.state === "unknown") return { unknown: true, signature: null, cards: new Map() };
  const { validation, cards } = deck.check;
  return {
    // Only Commander decks get this check; the permanent unknown state of
    // another format is not a missing-facts failure.
    unknown: validation.state === "unknown" && validation.format === "commander-paper-multiplayer",
    signature: [validation.state, ...[...new Set(validation.issues)].sort()].join("|"),
    cards: new Map(cards.map((card) => [`${card.oracleId}:${card.status}`, card])),
  };
}

/**
 * The one visible sentence after a manual update, or null when no saved deck
 * changed. Decks are matched by deck and active version, so an edit made during
 * the job is not compared against an older version.
 */
export function deckValidationChangeNotice(
  before: DeckValidationSnapshotResponse,
  after: DeckValidationSnapshotResponse,
  update: DeckValidationUpdate,
): string | null {
  const changed: string[] = [];
  for (const deck of after.decks) {
    const previous = before.decks.find(
      (candidate) => candidate.deckId === deck.deckId && candidate.deckVersionId === deck.deckVersionId,
    );
    if (!previous) continue;
    const next = deckCheck(deck);
    const old = deckCheck(previous);
    const added = [...next.cards].filter(([key]) => !old.cards.has(key)).map(([, card]) => cardChangeText(card, true));
    const removed = [...old.cards]
      .filter(([key]) => !next.cards.has(key))
      .map(([, card]) => cardChangeText(card, false));
    const cardText = [...added, ...removed].join("; ");
    const checkabilityChanged = next.unknown !== old.unknown;
    const validationChanged = next.signature !== null && old.signature !== null && next.signature !== old.signature;
    if (cardText === "" && !checkabilityChanged && !validationChanged) continue;

    if (next.unknown) {
      changed.push(`${deck.title} couldn't be checked${cardText === "" ? "" : `: ${cardText}`}.`);
    } else if (cardText !== "") {
      changed.push(`${deck.title}: ${cardText}.`);
    } else if (deck.check.state === "checked" && validationChanged) {
      changed.push(`${deck.title}: validation is now ${validationStateCopy[deck.check.validation.state]}.`);
    } else {
      changed.push(`${deck.title}: validation can be checked again.`);
    }
  }
  if (changed.length === 0) return null;
  return `${maintenanceUpdateLabel(update)} changed ${changed.length} saved deck${
    changed.length === 1 ? "" : "s"
  }. ${changed.join(" ")}`;
}
