import {
  type CatalogReviewBinding,
  canonicalizeDeckDocument,
  type DeckDocument,
  type DeckEntry,
  type DeckToken,
} from "@mtg-tool/shared";

export type DeckSaveSnapshot = { document: DeckDocument; catalogReview?: CatalogReviewBinding };
/** "unsaved" is a Build mode draft waiting for the user's Save; "waiting" is the plain view's autosave debounce. */
export type DeckSaveState = "idle" | "waiting" | "saving" | "failed" | "unsaved";

/** What a failed write left behind, decided by a read-only look at the live head (#1669).
 * transient: head and catalog binding unchanged, so Retry resends against the same base.
 * committed: an earlier attempt is the head (verified); only later edits remain, and Retry writes them on top.
 * catalog: same head, but the catalog binding moved; Retry rebinds to `head` and resends once.
 * conflict: someone else advanced the head; the draft is kept to review, never resent.
 * unknown: the check itself failed; the draft is kept and the check can be repeated. */
export type DeckSaveFailure =
  | { kind: "transient" }
  | { kind: "committed" }
  | { kind: "catalog"; head: DeckSaveSnapshot }
  | { kind: "conflict"; head: DeckSaveSnapshot }
  | { kind: "unknown" };

/** Read-only recovery hooks supplied by the screen; neither may write a revision. */
export interface DeckSaveRecovery {
  readHead: () => Promise<DeckSaveSnapshot>;
  /** An attempt was verified as the head; the screen shows it as saved. */
  adopted: (head: DeckSaveSnapshot) => void;
}

const sameJson = (left: unknown, right: unknown) => JSON.stringify(left ?? null) === JSON.stringify(right ?? null);

/** True only for the exact successor of `base` whose canonical contents equal the attempt.
 * The server mints the final version ID; both sides pass `canonicalizeDeckDocument` (entry order with entry ID as
 * tie-breaker, token order), so version IDs, entry ID order, a 409 and card counts do not decide it. */
function isCommittedAttempt(head: DeckDocument, base: DeckDocument, entries: DeckEntry[], tokens: DeckToken[]) {
  if (
    head.deckId !== base.deckId ||
    head.version.previousVersionId !== base.version.versionId ||
    head.version.revision !== base.version.revision + 1
  )
    return false;
  try {
    const attempt = canonicalizeDeckDocument({ ...base, version: { ...base.version, entries, tokens } }).version;
    const stored = canonicalizeDeckDocument(head).version;
    return sameJson(
      { ...attempt, versionId: 0, revision: 0, previousVersionId: 0, createdAt: 0 },
      { ...stored, versionId: 0, revision: 0, previousVersionId: 0, createdAt: 0 },
    );
  } catch {
    return false;
  }
}

/** One guarded write at a time. Later clicks retain their complete desired entries and tokens
 * while the acknowledged head/review advances beneath them. A failed write keeps its
 * edits for the user to retry or discard; nothing is replayed automatically.
 * In `manual` mode (Build mode) edits stay a draft: only `commit()` writes, as one revision. */
export class DeckEditBuffer {
  private desired: DeckEntry[] | null = null;
  private desiredTokens: DeckToken[] | null = null;
  private submitted: DeckEntry[] | null = null;
  private submittedTokens: DeckToken[] | null = null;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private saving: Promise<boolean> | null = null;
  private firstEditAt = 0;
  private lastEditAt = 0;
  private forcing = false;
  private failed = false;
  private kept: DeckEntry[] | null = null;
  private keptTokens: DeckToken[] | null = null;
  /** The entries and tokens of the failed write, kept apart from `kept`, which also holds edits made while it ran. */
  private attempted: { entries: DeckEntry[]; tokens: DeckToken[] } | null = null;
  private checking: Promise<boolean> | null = null;
  private epoch = 0;
  failure: DeckSaveFailure | null = null;
  manual = false;
  constructor(
    private base: DeckSaveSnapshot,
    private readonly save: (
      base: DeckSaveSnapshot,
      entries: DeckEntry[],
      tokens: DeckToken[],
    ) => Promise<DeckSaveSnapshot>,
    private readonly publish: (document: DeckDocument, state: DeckSaveState) => void,
    private readonly onError: (error: unknown) => void,
    private readonly recovery?: DeckSaveRecovery,
  ) {}
  /** The saved revision the draft was started from. */
  get baseDocument() {
    return this.base.document;
  }
  /** Ignore any recovery read still in flight; the draft was discarded or replaced. */
  abandon() {
    this.epoch++;
    this.checking = null;
  }
  /** Retry may write only when the last check found nothing newer than the base. */
  get canResend() {
    const kind = this.failure?.kind;
    return !this.checking && kind !== "conflict" && kind !== "unknown";
  }
  get pending() {
    return (
      this.desired !== null ||
      this.desiredTokens !== null ||
      this.saving !== null ||
      this.kept !== null ||
      this.keptTokens !== null
    );
  }
  /** True while a failed write's edits wait for Retry or Discard. */
  get hasKept() {
    return this.kept !== null || this.keptTokens !== null;
  }
  /** The draft differs from the saved head, or a write is still in flight. */
  get dirty() {
    const entries = this.desired ?? this.kept;
    const tokens = this.desiredTokens ?? this.keptTokens;
    return (
      this.saving !== null ||
      (entries !== null && JSON.stringify(entries) !== JSON.stringify(this.base.document.version.entries)) ||
      (tokens !== null && JSON.stringify(tokens) !== JSON.stringify(this.base.document.version.tokens))
    );
  }
  /** Edits that must not be lost silently: a failed write's, or a manual draft's not yet in flight. */
  get unsaved() {
    return this.kept !== null || this.keptTokens !== null || (this.manual && this.saving === null && this.dirty);
  }
  get document(): DeckDocument {
    return {
      ...this.base.document,
      version: {
        ...this.base.document.version,
        entries: this.desired ?? this.submitted ?? this.kept ?? this.base.document.version.entries,
        tokens: this.desiredTokens ?? this.submittedTokens ?? this.keptTokens ?? this.base.document.version.tokens,
      },
    };
  }
  /** `tokens` is supplied only by a token-printing edit; card edits keep any token draft. */
  edit(entries: DeckEntry[], tokens?: DeckToken[]) {
    if (this.failed)
      throw new Error("This deck has unsaved changes that failed to save. Save or discard them before editing again.");
    if (!this.desired && !this.desiredTokens) this.firstEditAt = Date.now();
    this.lastEditAt = Date.now();
    this.desired = entries;
    if (tokens) this.desiredTokens = tokens;
    // A manual draft that returns to the saved version is clean again.
    if (
      this.manual &&
      !this.saving &&
      JSON.stringify(entries) === JSON.stringify(this.base.document.version.entries) &&
      JSON.stringify(this.desiredTokens ?? this.base.document.version.tokens) ===
        JSON.stringify(this.base.document.version.tokens)
    ) {
      this.desired = null;
      this.desiredTokens = null;
    }
    this.publish(this.document, this.saving ? "saving" : this.manual ? (this.pending ? "unsaved" : "idle") : "waiting");
    this.schedule();
  }
  private schedule() {
    clearTimeout(this.timer);
    if ((!this.desired && !this.desiredTokens) || this.saving || this.manual) return;
    // Cap the debounce delay at two seconds; an earlier write must finish first.
    const due = this.forcing ? 0 : Math.min(this.lastEditAt + 400, this.firstEditAt + 2000) - Date.now();
    this.timer = setTimeout(
      () => {
        void this.start();
      },
      Math.max(0, due),
    );
  }
  private start(): Promise<boolean> {
    clearTimeout(this.timer);
    if (this.saving) return this.saving;
    if (!this.desired && !this.desiredTokens) return Promise.resolve(!this.failed);
    const entries = this.desired ?? this.base.document.version.entries;
    const tokens = this.desiredTokens ?? this.base.document.version.tokens;
    this.desired = null;
    this.desiredTokens = null;
    if (
      JSON.stringify(entries) === JSON.stringify(this.base.document.version.entries) &&
      JSON.stringify(tokens) === JSON.stringify(this.base.document.version.tokens)
    ) {
      this.publish(this.document, "idle");
      return Promise.resolve(true);
    }
    this.submitted = entries;
    this.submittedTokens = tokens;
    // Keep the submitted draft visible while later edits are still accepted.
    const submitted = {
      ...this.base.document,
      version: { ...this.base.document.version, entries, tokens },
    };
    this.publish(submitted, "saving");
    const predecessor = this.base;
    const epoch = this.epoch;
    this.saving = this.save(predecessor, entries, tokens)
      .then(
        (saved) => {
          if (epoch !== this.epoch) return false;
          this.base = saved;
          return true;
        },
        async (error: unknown) => {
          if (epoch !== this.epoch) return false;
          this.attempted = { entries, tokens };
          this.kept = this.desired ?? entries;
          this.keptTokens = this.desiredTokens ?? tokens;
          this.desired = null;
          this.desiredTokens = null;
          this.failed = true;
          this.failure = null;
          this.onError(error);
          // A failure never proves the write was lost: read the head before offering anything.
          return this.reconcile();
        },
      )
      .finally(() => {
        this.saving = null;
        this.submitted = null;
        this.submittedTokens = null;
        if (epoch !== this.epoch) return;
        this.publish(
          this.document,
          this.desired || this.desiredTokens
            ? this.manual
              ? "unsaved"
              : "waiting"
            : this.kept || this.keptTokens
              ? "failed"
              : "idle",
        );
        this.schedule();
      });
    return this.saving;
  }
  /** Read the live head and decide what the failed write left behind. Read-only: it never creates a revision.
   * Resolves true when the attempt is verified as the head and no later edit remains. */
  private async reconcile(): Promise<boolean> {
    const attempted = this.attempted;
    const epoch = this.epoch;
    if (!this.recovery || !attempted) {
      this.failure = { kind: "transient" };
      return false;
    }
    let head: DeckSaveSnapshot;
    try {
      head = await this.recovery.readHead();
    } catch {
      if (epoch === this.epoch) this.failure = { kind: "unknown" };
      return false;
    }
    if (epoch !== this.epoch) return false;
    const base = this.base.document.version;
    if (head.document.deckId !== this.base.document.deckId) {
      this.failure = { kind: "unknown" };
    } else if (head.document.version.versionId === base.versionId) {
      this.failure = sameJson(head.catalogReview, this.base.catalogReview)
        ? { kind: "transient" }
        : { kind: "catalog", head };
    } else if (isCommittedAttempt(head.document, this.base.document, attempted.entries, attempted.tokens)) {
      this.base = head;
      this.attempted = null;
      this.recovery.adopted(head);
      // Only edits made after the attempt remain; they are never replayed on their own.
      const later =
        !sameJson(this.kept, attempted.entries) || !sameJson(this.keptTokens, attempted.tokens) ? this.kept : null;
      if (!later) {
        this.kept = null;
        this.keptTokens = null;
        this.failed = false;
        this.failure = null;
        return true;
      }
      this.failure = { kind: "committed" };
    } else {
      this.failure = { kind: "conflict", head };
    }
    return false;
  }
  /** Look at the head again without writing (after an unknown outcome, or to refresh a conflict's review). */
  recheck(): Promise<boolean> {
    if (!this.hasKept || this.saving) return Promise.resolve(!this.failed);
    const epoch = this.epoch;
    this.checking ??= this.reconcile().then((clean) => {
      if (epoch !== this.epoch) return false;
      this.checking = null;
      this.publish(this.document, clean ? "idle" : "failed");
      return clean;
    });
    return this.checking;
  }
  /** Resend the kept edits once, explicitly. A changed head is never resent over. A changed catalog binding is
   * rebound to the head just read only when `rebind` is set by the user's own choice; the server still guards it. */
  retry(rebind = false): Promise<boolean> {
    const kept = this.kept;
    const keptTokens = this.keptTokens;
    if (!kept && !keptTokens) return Promise.resolve(!this.failed);
    if (this.checking) return this.checking;
    if (!this.canResend || (this.failure?.kind === "catalog" && !rebind)) return this.recheck();
    if (this.failure?.kind === "catalog") {
      const { catalogReview } = this.failure.head;
      this.base = { document: this.base.document, ...(catalogReview ? { catalogReview } : {}) };
    }
    this.kept = null;
    this.keptTokens = null;
    this.attempted = null;
    this.failure = null;
    this.failed = false;
    this.edit(kept ?? this.base.document.version.entries, keptTokens ?? this.base.document.version.tokens);
    return this.commit();
  }
  /** Autosave paths (navigation, unmount, export) call this; a manual draft is never written by them. */
  flush(): Promise<boolean> {
    return this.manual ? (this.saving ?? Promise.resolve(!this.failed)) : this.commit();
  }
  /** Write everything now, even a manual draft. */
  async commit(): Promise<boolean> {
    this.forcing = true;
    try {
      if (this.manual) {
        // One explicit Save writes one revision; edits made while it is in flight stay an unsaved draft.
        if (this.saving && !(await this.saving)) return false;
        return (await this.start()) && !this.failed;
      }
      while (this.pending) {
        if (!(await this.start())) return false;
      }
      return !this.failed;
    } finally {
      this.forcing = false;
    }
  }
}
