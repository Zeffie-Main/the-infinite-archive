export interface PreviewCacheOptions {
  maxEntries?: number;
  ttlMilliseconds?: number;
  now?: () => number;
}

interface StoredEntry<TEntry> {
  readonly entry: TEntry;
  readonly expiresAt: number;
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const child of Object.values(value as Record<string, unknown>)) {
      deepFreeze(child);
    }
    Object.freeze(value);
  }
  return value;
}

/**
 * Bounded process-local preview cache keyed by review fingerprint.
 *
 * - `pick` copies only the entry's declared fields, so caller-supplied extras
 *   (handles, CSV text, preview rows) are never retained.
 * - Entries are cloned on insertion; their plain-object graph is deeply frozen.
 *   A Map value is cloned but its entries stay mutable, so readers must treat
 *   every retrieved entry as read-only rather than relying on the freeze.
 * - Duplicate-key insertion deletes the key before capacity pruning so
 *   refreshing one entry cannot evict an unrelated entry.
 * - Expiry uses exact `<=` comparison against the injected clock.
 */
export class PreviewCache<TEntry> {
  private readonly entries = new Map<string, StoredEntry<TEntry>>();
  private readonly maxEntries: number;
  private readonly ttlMilliseconds: number;
  private readonly now: () => number;

  constructor(
    private readonly pick: (entry: TEntry) => TEntry,
    options: PreviewCacheOptions = {},
  ) {
    this.maxEntries = options.maxEntries ?? 32;
    this.ttlMilliseconds = options.ttlMilliseconds ?? 10 * 60_000;
    this.now = options.now ?? (() => Date.now());
  }

  set(fingerprint: string, entry: TEntry): void {
    const cloned = deepFreeze(structuredClone(this.pick(entry)));

    // Duplicate key refresh: delete before capacity pruning.
    this.entries.delete(fingerprint);

    this.pruneExpired();

    while (this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }

    if (this.maxEntries > 0) {
      this.entries.set(fingerprint, {
        entry: cloned,
        expiresAt: this.now() + this.ttlMilliseconds,
      });
    }
  }

  get(fingerprint: string): TEntry | undefined {
    const stored = this.entries.get(fingerprint);
    if (!stored) return undefined;

    if (stored.expiresAt <= this.now()) {
      this.entries.delete(fingerprint);
      return undefined;
    }

    return stored.entry;
  }

  delete(fingerprint: string): void {
    this.entries.delete(fingerprint);
  }

  clear(): void {
    this.entries.clear();
  }

  get size(): number {
    return this.entries.size;
  }

  private pruneExpired(): void {
    const now = this.now();
    for (const [key, stored] of this.entries) {
      if (stored.expiresAt <= now) this.entries.delete(key);
    }
  }
}
