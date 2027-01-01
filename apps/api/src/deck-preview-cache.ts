import type { CatalogReviewBinding, DeckFileImportPreview } from "@mtg-tool/data";

interface CacheEntry {
  preview: DeckFileImportPreview;
  bytes: number;
  createdAt: number;
}

/**
 * A bounded, TTL-limited, process-memory reuse of a deterministic deck-file
 * review (D080). It is keyed by format + active catalog snapshot + raw source
 * SHA-256, so a hit is only ever returned for identical content under the same
 * active snapshot. Split reviews additionally bind the store, generation,
 * dependency set, activation sequence, reference epoch and gate revision.
 * Entries expire deterministically and are evicted oldest-first
 * past the entry/byte bounds. No durable deck-file data is retained; a miss or
 * expiry always falls back to a full deterministic review.
 */
export class DeckImportPreviewCache {
  private readonly entries = new Map<string, CacheEntry>();
  private totalBytes = 0;

  constructor(
    private readonly maxEntries = 32,
    private readonly maxBytes = 16 * 1024 * 1024,
    private readonly ttlMilliseconds = 10 * 60 * 1000,
    private readonly now: () => number = () => Date.now(),
  ) {}

  static key(format: string, snapshotId: string, sourceHash: string, binding?: CatalogReviewBinding): string {
    // An ordered tuple avoids object insertion-order differences and delimiter collisions.
    if (binding) return JSON.stringify([format, snapshotId, sourceHash, binding.version, binding.storeId,
      binding.generationId, binding.dependencySetId, binding.activationSequence,
      binding.referenceEpoch, binding.gateRevision, binding.sourceSnapshotId]);
    return `${format}\0${snapshotId}\0${sourceHash}`;
  }

  get(key: string): DeckFileImportPreview | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (this.now() - entry.createdAt > this.ttlMilliseconds) {
      this.entries.delete(key);
      this.totalBytes -= entry.bytes;
      return undefined;
    }
    // Refresh recency so eviction removes the least-recently-used entry.
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.preview;
  }

  set(key: string, preview: DeckFileImportPreview, bytes: number): void {
    const existing = this.entries.get(key);
    if (existing) this.totalBytes -= existing.bytes;
    this.entries.set(key, { preview, bytes, createdAt: this.now() });
    this.totalBytes += bytes;
    this.evict();
  }

  get size(): number {
    return this.entries.size;
  }

  private evict(): void {
    for (const [key, entry] of this.entries) {
      if (this.entries.size <= this.maxEntries && this.totalBytes <= this.maxBytes) break;
      if (this.entries.size <= 1) break;
      this.entries.delete(key);
      this.totalBytes -= entry.bytes;
    }
  }
}
