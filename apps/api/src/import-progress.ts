// Measured progress for the one-step collection import. The preview resolves
// every source row, the guarded apply re-validates them, and only then does the
// single synchronous commit run; the two row passes share one 0..100 scale so the
// polled bar never moves backwards.
export type ImportProgressPhase = "reading" | "matching" | "preparing" | "saving";

export interface ImportProgressSnapshot {
  phase: ImportProgressPhase;
  completed: number;
  total: number;
  percent: number;
  done: boolean;
}

const MATCHING_START = 5;
const MATCHING_SPAN = 50;
const PREPARING_START = 55;
const PREPARING_SPAN = 35;
// The commit is one synchronous transaction with no rows to measure, so the
// announced Saving phase holds here until success reports 100.
const SAVING_PERCENT = 95;

const IDLE_TTL_MS = 120_000;
const TERMINAL_TTL_MS = 600_000;
const MAX_ENTRIES = 1_000;

/** Rows completed in a phase mapped onto the shared import scale. */
function importProgressPercent(phase: ImportProgressPhase, completed: number, total: number): number {
  if (phase === "saving") return SAVING_PERCENT;
  if (!Number.isSafeInteger(completed) || completed < 0) completed = 0;
  if (!Number.isSafeInteger(total) || total <= 0) {
    return phase === "reading" ? 0 : phase === "matching" ? MATCHING_START : PREPARING_START;
  }
  const ratio = Math.min(completed / total, 1);
  const percent =
    phase === "reading"
      ? 0
      : phase === "matching"
        ? MATCHING_START + Math.round(ratio * MATCHING_SPAN)
        : PREPARING_START + Math.round(ratio * PREPARING_SPAN);
  return Math.max(0, Math.min(100, percent));
}

interface ProgressEntry extends ImportProgressSnapshot {
  updatedAt: number;
}

export class ImportProgressTracker {
  private readonly entries = new Map<string, ProgressEntry>();

  constructor(
    private readonly now: () => number = Date.now,
    private readonly idleTtlMs = IDLE_TTL_MS,
    private readonly terminalTtlMs = TERMINAL_TTL_MS,
  ) {}

  /**
   * Starts a run for this id. A new import may reuse an id whose previous run
   * finished, so the old done flag and percentage are discarded, never inherited.
   */
  start(importId: string, phase: ImportProgressPhase = "reading"): void {
    this.prune();
    this.entries.delete(importId);
    this.entries.set(importId, {
      phase,
      completed: 0,
      total: 0,
      percent: importProgressPercent(phase, 0, 0),
      done: false,
      updatedAt: this.now(),
    });
    this.trim();
  }

  update(importId: string, phase: ImportProgressPhase, completed: number, total: number): void {
    this.prune();
    const previous = this.entries.get(importId);
    this.entries.set(importId, {
      phase,
      completed,
      total,
      // A late poll or an out-of-order callback never reverses the bar.
      percent: Math.max(previous?.percent ?? 0, importProgressPercent(phase, completed, total)),
      done: previous?.done ?? false,
      updatedAt: this.now(),
    });
    this.trim();
  }

  /**
   * Announces the single synchronous commit just before it starts. The percent
   * is the announced Saving position, not a measurement; the timestamp refresh
   * keeps a slow commit from expiring mid-flight.
   */
  beginSave(importId: string): void {
    this.prune();
    const previous = this.entries.get(importId);
    this.entries.set(importId, {
      phase: "saving",
      completed: previous?.completed ?? 0,
      total: previous?.total ?? 0,
      percent: Math.max(previous?.percent ?? 0, SAVING_PERCENT),
      done: false,
      updatedAt: this.now(),
    });
    this.trim();
  }

  complete(importId: string): void {
    const previous = this.entries.get(importId);
    const total = previous?.total ?? 0;
    this.entries.set(importId, {
      phase: previous?.phase ?? "saving",
      completed: total,
      total,
      percent: 100,
      done: true,
      updatedAt: this.now(),
    });
    this.trim();
  }

  /** A failed import is terminal below 100 even when nothing was measured. */
  fail(importId: string): void {
    this.prune();
    const previous = this.entries.get(importId);
    this.entries.set(importId, {
      phase: previous?.phase ?? "reading",
      completed: previous?.completed ?? 0,
      total: previous?.total ?? 0,
      percent: previous?.percent ?? 0,
      done: true,
      updatedAt: this.now(),
    });
    this.trim();
  }

  get(importId: string): ImportProgressSnapshot | undefined {
    this.prune();
    const entry = this.entries.get(importId);
    if (!entry) return undefined;
    return {
      phase: entry.phase,
      completed: entry.completed,
      total: entry.total,
      percent: entry.percent,
      done: entry.done,
    };
  }

  clear(): void {
    this.entries.clear();
  }

  private prune(): void {
    const now = this.now();
    for (const [importId, entry] of this.entries) {
      // A finished import keeps answering polls long enough for a slow commit
      // and its first poll; an idle in-flight one only needs the short window.
      if (now - entry.updatedAt > (entry.done ? this.terminalTtlMs : this.idleTtlMs)) {
        this.entries.delete(importId);
      }
    }
  }

  private trim(): void {
    // Soft cap: a live run is never dropped, so only finished entries make room.
    for (const [importId, entry] of this.entries) {
      if (this.entries.size <= MAX_ENTRIES) return;
      if (entry.done) this.entries.delete(importId);
    }
  }
}
