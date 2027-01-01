import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import {
  type DeckBuildabilityInput,
  type DeckBuildabilityResult,
  deckBuildabilityResultSchema,
} from "@mtg-tool/shared";
import { describe, expect, it } from "vitest";
import { ComparisonRunnerError, type ComparisonWorkerLike, createComparisonRunner } from "./comparison-runner.js";
import { COMPARISON_MAX_RESULT_BYTES, encodeComparisonPair, encodeComparisonResult } from "./comparison-worker.js";

function minimalInput(): DeckBuildabilityInput {
  return {
    deckId: randomUUID(),
    versionId: randomUUID(),
    entries: [],
    scopes: [],
    lots: [],
    basicLandFacts: [],
    options: {
      collectionIds: [],
      boards: [],
      includeBasicLands: false,
      useSpecifiedVersions: false,
      lookInOtherDecks: false,
      allowProxies: false,
      languages: null,
    },
  };
}

function scopedInput(): DeckBuildabilityInput {
  const input = minimalInput();
  const first = randomUUID();
  const second = randomUUID();
  input.scopes = [
    {
      collectionId: second,
      displayName: "Second binder",
      kind: "binder",
      state: "available",
      activeSnapshotId: "snapshot-2",
    },
    {
      collectionId: first,
      displayName: "First deck",
      kind: "registered-deck",
      state: "unavailable",
      activeSnapshotId: null,
    },
  ];
  input.options.collectionIds = [second, first];
  input.options.lookInOtherDecks = true;
  return input;
}

function oversizedResult(input: DeckBuildabilityInput): DeckBuildabilityResult {
  const collectionId = randomUUID();
  const rows = Array.from({ length: 20_000 }, () => ({
    entryId: randomUUID(),
    state: "shortage" as const,
    requiredQuantity: 1,
    matchedQuantity: 0,
    missingQuantity: 1,
    reasons: [],
    candidates: [0, 1, 2].map(() => ({
      lot: {
        lotId: randomUUID(),
        collectionId,
        snapshotId: "snapshot",
        oracleId: randomUUID(),
        printingId: null,
        finish: null,
        language: null,
        quantity: 1,
        freeQuantity: { state: "known" as const, value: 0 },
        proxy: { state: "known" as const, value: false },
      },
      collectionName: "Binder",
      locationKind: "binder" as const,
      state: "excluded" as const,
      reasons: ["no-free-copies"],
      matchedQuantity: 0,
    })),
  }));
  return deckBuildabilityResultSchema.parse({
    state: "compared",
    deckId: input.deckId,
    versionId: input.versionId,
    options: input.options,
    scopes: [],
    rows,
    requiredQuantity: rows.length,
    matchedQuantity: 0,
    missingQuantity: rows.length,
    unknownQuantity: 0,
  });
}

function heavyInput(entryCount = 40, lotCount = 150): DeckBuildabilityInput {
  const input = minimalInput();
  const collectionId = randomUUID();
  const oracleId = randomUUID();
  input.scopes = [
    {
      collectionId,
      displayName: "Authored binder",
      kind: "binder",
      state: "available",
      activeSnapshotId: "snapshot-heavy",
    },
  ];
  input.options.collectionIds = [collectionId];
  input.entries = Array.from({ length: entryCount }, () => ({
    entryId: randomUUID(),
    board: "mainboard" as const,
    quantity: 1,
    name: "Authored requirement",
    identity: { state: "known" as const, oracleId },
    printing: { state: "unlocked" as const },
  }));
  input.lots = Array.from({ length: lotCount }, () => ({
    lotId: randomUUID(),
    collectionId,
    snapshotId: "snapshot-heavy",
    oracleId,
    printingId: null,
    finish: null,
    language: null,
    quantity: 1,
    freeQuantity: { state: "known" as const, value: 1 },
    proxy: { state: "known" as const, value: false },
  }));
  return input;
}

function comparedResult(
  input: DeckBuildabilityInput,
  requiredQuantity: number,
  useSpecifiedVersions = input.options.useSpecifiedVersions,
): DeckBuildabilityResult {
  return deckBuildabilityResultSchema.parse({
    state: "compared",
    deckId: input.deckId,
    versionId: input.versionId,
    options: { ...input.options, useSpecifiedVersions },
    scopes: [],
    rows: [],
    requiredQuantity,
    matchedQuantity: 0,
    missingQuantity: requiredQuantity,
    unknownQuantity: 0,
  });
}

function comparedJson(input: DeckBuildabilityInput, requiredQuantity: number): string {
  return JSON.stringify(comparedResult(input, requiredQuantity));
}

type FakeTermination = "pending" | "resolve" | "reject" | "throw";

class FakeComparisonWorker implements ComparisonWorkerLike {
  private readonly emitter = new EventEmitter();
  private readonly termination: Promise<number>;
  private resolveTermination!: (code: number) => void;
  readonly terminationError = new Error("authored terminate failure");
  readonly posted: unknown[] = [];
  terminateCalls = 0;

  constructor(
    private readonly behavior: FakeTermination = "pending",
    private readonly onPost?: (message: unknown, worker: FakeComparisonWorker) => void,
  ) {
    this.termination = new Promise<number>((resolve) => {
      this.resolveTermination = resolve;
    });
  }

  on(event: "message", listener: (message: unknown) => void): this;
  on(event: "error", listener: (error: Error) => void): this;
  on(event: "exit", listener: (code: number) => void): this;
  on(event: "message" | "error" | "exit", listener: (...args: never[]) => void): this {
    this.emitter.on(event, listener);
    return this;
  }

  postMessage(message: unknown): void {
    this.posted.push(message);
    this.onPost?.(message, this);
  }

  terminate(): Promise<number> {
    this.terminateCalls += 1;
    if (this.behavior === "resolve") return Promise.resolve(0);
    if (this.behavior === "reject") return Promise.reject(this.terminationError);
    if (this.behavior === "throw") throw this.terminationError;
    return this.termination;
  }

  finishTermination(code = 0): void {
    this.resolveTermination(code);
  }

  emitMessage(message: unknown): void {
    this.emitter.emit("message", message);
  }

  emitError(error: Error): void {
    this.emitter.emit("error", error);
  }

  emitExit(code = 0): void {
    this.emitter.emit("exit", code);
  }
}

function postedId(worker: FakeComparisonWorker): number {
  const message = worker.posted.at(-1);
  if (typeof message !== "object" || message === null || !("id" in message) || typeof message.id !== "number")
    throw new Error("the runner posted no request id");
  return message.id;
}

function respond(worker: FakeComparisonWorker, json: string): void {
  worker.emitMessage({ id: postedId(worker), kind: "result", json });
}

function respondWithInput(worker: FakeComparisonWorker, message: unknown, quantity: number): void {
  if (typeof message !== "object" || message === null || !("id" in message) || typeof message.id !== "number")
    throw new Error("the runner posted an invalid request");
  if (!("input" in message)) throw new Error("the runner posted no input");
  worker.emitMessage({
    id: message.id,
    kind: "result",
    json: comparedJson(message.input as DeckBuildabilityInput, quantity),
  });
}

describe("comparison runner", () => {
  it("returns validated semantic output for a minimal input", async () => {
    const runner = createComparisonRunner({ timeoutMs: 10_000 });
    try {
      const input = scopedInput();
      const result = await runner.run(input);
      expect(result.state).toBe("compared");
      if (result.state !== "compared") throw new Error("expected a compared result");

      expect(result.options.collectionIds).toEqual([...input.options.collectionIds].sort());
      expect(result.scopes.map((scope) => scope.collectionId)).toEqual(
        input.scopes.map((scope) => scope.collectionId).sort(),
      );
      expect(result.rows).toEqual([]);
      expect(result.requiredQuantity).toBe(0);
      expect(result.matchedQuantity).toBe(0);
      expect(result.missingQuantity).toBe(0);
      expect(result.unknownQuantity).toBe(0);
      expect(runner.busy).toBe(false);
    } finally {
      await runner.close();
    }
  });

  it("returns exact and relaxed results from one pair worker run", async () => {
    const runner = createComparisonRunner({ timeoutMs: 10_000 });
    try {
      const [exact, relaxed] = await runner.runPair(scopedInput());
      if (exact.state !== "compared" || relaxed.state !== "compared") throw new Error("expected compared results");
      expect(exact.options.useSpecifiedVersions).toBe(true);
      expect(relaxed.options.useSpecifiedVersions).toBe(false);
      expect(exact.rows).toEqual([]);
      expect(relaxed.rows).toEqual([]);
      expect(runner.busy).toBe(false);
    } finally {
      await runner.close();
    }
  });

  it("rejects an already aborted signal without starting work", async () => {
    const runner = createComparisonRunner({ timeoutMs: 10_000 });
    try {
      const controller = new AbortController();
      controller.abort();
      await expect(runner.run(minimalInput(), controller.signal)).rejects.toMatchObject({ code: "comparison-aborted" });
      expect(runner.busy).toBe(false);
    } finally {
      await runner.close();
    }
  });

  it("aborts an active task, terminates the worker and releases busy after termination", async () => {
    const fake = new FakeComparisonWorker();
    const runner = createComparisonRunner({ timeoutMs: 10_000, createWorker: () => fake });
    try {
      const controller = new AbortController();
      const pending = runner.run(minimalInput(), controller.signal);
      controller.abort();
      expect(runner.busy).toBe(true);
      expect(fake.terminateCalls).toBe(1);
      fake.finishTermination(0);
      await expect(pending).rejects.toMatchObject({ code: "comparison-aborted" });
      expect(runner.busy).toBe(false);
    } finally {
      await runner.close();
    }
  });

  it("enforces the deadline and releases busy only after termination", async () => {
    const fake = new FakeComparisonWorker();
    const runner = createComparisonRunner({ timeoutMs: 1, createWorker: () => fake });
    try {
      const pending = runner.run(minimalInput());
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(fake.terminateCalls).toBe(1);
      expect(runner.busy).toBe(true);
      fake.finishTermination(0);
      await expect(pending).rejects.toMatchObject({ code: "comparison-timeout" });
      expect(runner.busy).toBe(false);
    } finally {
      await runner.close();
    }
  });

  it("applies the same deadline to a pair run", async () => {
    const runner = createComparisonRunner({ timeoutMs: 1 });
    try {
      await expect(runner.runPair(minimalInput())).rejects.toMatchObject({ code: "comparison-timeout" });
      expect(runner.busy).toBe(false);
    } finally {
      await runner.close();
    }
  });

  it("rejects overlapping work with a typed busy error", async () => {
    const runner = createComparisonRunner({ timeoutMs: 10_000 });
    try {
      const first = runner.run(minimalInput());
      await expect(runner.run(minimalInput())).rejects.toMatchObject({ code: "comparison-busy" });
      await first;
      expect(runner.busy).toBe(false);
    } finally {
      await runner.close();
    }
  });

  it("rejects a pair run while a comparison is busy", async () => {
    const runner = createComparisonRunner({ timeoutMs: 10_000 });
    try {
      const first = runner.run(minimalInput());
      await expect(runner.runPair(minimalInput())).rejects.toMatchObject({ code: "comparison-busy" });
      await first;
      expect(runner.busy).toBe(false);
    } finally {
      await runner.close();
    }
  });

  it("refuses new work when closing and drains the active task", async () => {
    const runner = createComparisonRunner({ timeoutMs: 10_000 });
    const first = runner.run(minimalInput());
    expect(runner.busy).toBe(true);
    const closing = runner.close();
    expect(runner.busy).toBe(true);

    await expect(runner.run(minimalInput())).rejects.toMatchObject({ code: "comparison-closed" });
    await expect(first).rejects.toMatchObject({ code: "comparison-aborted" });
    await closing;
    expect(runner.busy).toBe(false);
  });

  it("returns valid comparison-too-large when encoded output exceeds the 16 MiB budget", () => {
    const input = minimalInput();
    const encoded = encodeComparisonResult(input, oversizedResult(input));
    expect(Buffer.byteLength(encoded, "utf8")).toBeLessThanOrEqual(COMPARISON_MAX_RESULT_BYTES);

    const result = deckBuildabilityResultSchema.parse(JSON.parse(encoded));
    expect(result.state).toBe("unavailable");
    if (result.state !== "unavailable") throw new Error("expected an unavailable result");
    expect(result.reason).toBe("comparison-too-large");
    expect(result.deckId).toBe(input.deckId);
    expect(result.versionId).toBe(input.versionId);
  });

  it("caps the combined pair result and returns both states as unavailable", () => {
    const input = minimalInput();
    const oversized = oversizedResult(input);
    const encoded = encodeComparisonPair(input, oversized, oversized);
    expect(Buffer.byteLength(encoded, "utf8")).toBeLessThanOrEqual(COMPARISON_MAX_RESULT_BYTES);

    const [exact, relaxed] = deckBuildabilityResultSchema.array().length(2).parse(JSON.parse(encoded));
    expect(exact).toMatchObject({ state: "unavailable", reason: "comparison-too-large" });
    expect(relaxed).toMatchObject({ state: "unavailable", reason: "comparison-too-large" });
  });

  it("posts the pair flag and rejects an oversized pair result", async () => {
    let starts = 0;
    const fake = new FakeComparisonWorker("resolve");
    const runner = createComparisonRunner({
      timeoutMs: 10_000,
      createWorker: () => {
        starts += 1;
        return fake;
      },
    });
    try {
      const input = minimalInput();
      const oversized = JSON.stringify(oversizedResult(input));
      const pending = runner.runPair(input);
      const request = fake.posted[0];
      expect(request).toMatchObject({ pair: true });
      if (typeof request !== "object" || request === null || !("id" in request) || typeof request.id !== "number")
        throw new Error("the runner posted no request id");
      fake.emitMessage({ id: request.id, kind: "result", json: `[${oversized},${oversized}]` });
      await expect(pending).rejects.toMatchObject({
        code: "comparison-protocol",
        message: "The comparison worker returned an oversized result",
      });
      expect(starts).toBe(1);
      expect(fake.terminateCalls).toBe(1);
      expect(runner.busy).toBe(false);
    } finally {
      await runner.close();
    }
  });

  it("reuses one warm worker across two successful runs", async () => {
    let starts = 0;
    const fake = new FakeComparisonWorker("resolve", (message, worker) => respondWithInput(worker, message, 2));
    const runner = createComparisonRunner({
      timeoutMs: 10_000,
      createWorker: () => {
        starts += 1;
        return fake;
      },
    });
    try {
      const first = await runner.run(minimalInput());
      if (first.state !== "compared") throw new Error("expected a compared result");
      expect(first.requiredQuantity).toBe(2);

      // A late reply from the finished run must not disturb the warm worker.
      fake.emitMessage({ id: 999, kind: "result", json: "not json" });

      const second = await runner.run(minimalInput());
      if (second.state !== "compared") throw new Error("expected a compared result");
      expect(second.requiredQuantity).toBe(2);
      expect(starts).toBe(1);
      expect(fake.posted).toHaveLength(2);
      expect(fake.terminateCalls).toBe(0);
    } finally {
      await runner.close();
    }
  });

  it("close terminates the warm worker", async () => {
    const fake = new FakeComparisonWorker("resolve", (message, worker) => respondWithInput(worker, message, 1));
    const runner = createComparisonRunner({ timeoutMs: 10_000, createWorker: () => fake });
    await runner.run(minimalInput());
    expect(fake.terminateCalls).toBe(0);
    await runner.close();
    expect(fake.terminateCalls).toBe(1);
  });

  it("terminates a timed-out worker and the next run succeeds on a fresh one", async () => {
    let created = 0;
    const first = new FakeComparisonWorker("resolve");
    const second = new FakeComparisonWorker("resolve", (message, worker) => respondWithInput(worker, message, 3));
    const runner = createComparisonRunner({
      timeoutMs: 20,
      createWorker: () => (++created === 1 ? first : second),
    });
    try {
      await expect(runner.run(minimalInput())).rejects.toMatchObject({ code: "comparison-timeout" });
      expect(first.terminateCalls).toBe(1);
      expect(runner.busy).toBe(false);

      const result = await runner.run(minimalInput());
      if (result.state !== "compared") throw new Error("expected a compared result");
      expect(result.requiredQuantity).toBe(3);
      expect(created).toBe(2);
      expect(second.posted).toHaveLength(1);
    } finally {
      await runner.close();
    }
  });

  it("replaces a crashed worker on the next run", async () => {
    let created = 0;
    const first = new FakeComparisonWorker("resolve");
    const second = new FakeComparisonWorker("resolve", (message, worker) => respondWithInput(worker, message, 5));
    const runner = createComparisonRunner({
      timeoutMs: 10_000,
      createWorker: () => (++created === 1 ? first : second),
    });
    try {
      const pending = runner.run(minimalInput());
      first.emitError(new Error("authored worker crash"));
      await expect(pending).rejects.toMatchObject({
        code: "comparison-worker-failed",
        message: "authored worker crash",
      });
      expect(first.terminateCalls).toBe(1);
      expect(runner.busy).toBe(false);

      const result = await runner.run(minimalInput());
      if (result.state !== "compared") throw new Error("expected a compared result");
      expect(result.requiredQuantity).toBe(5);
      expect(created).toBe(2);
    } finally {
      await runner.close();
    }
  });

  it("cancels a real active comparison well before its deadline", async () => {
    const runner = createComparisonRunner({ timeoutMs: 10_000 });
    try {
      const controller = new AbortController();
      const started = Date.now();
      const pending = runner.run(heavyInput(), controller.signal);
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(runner.busy).toBe(true);
      controller.abort();
      await expect(pending).rejects.toMatchObject({ code: "comparison-aborted" });
      expect(Date.now() - started).toBeLessThan(5_000);
      expect(runner.busy).toBe(false);
    } finally {
      await runner.close();
    }
  });

  it("ignores a result that arrives after abort", async () => {
    const fake = new FakeComparisonWorker("resolve");
    const runner = createComparisonRunner({ timeoutMs: 10_000, createWorker: () => fake });
    try {
      const input = minimalInput();
      const controller = new AbortController();
      const pending = runner.run(input, controller.signal);
      const id = postedId(fake);
      controller.abort();
      fake.emitMessage({ id, kind: "result", json: comparedJson(input, 1) });
      fake.emitExit(0);
      await expect(pending).rejects.toMatchObject({ code: "comparison-aborted" });
      expect(runner.busy).toBe(false);
    } finally {
      await runner.close();
    }
  });

  it("keeps the first result and ignores duplicate messages", async () => {
    const fake = new FakeComparisonWorker("resolve");
    const runner = createComparisonRunner({ timeoutMs: 10_000, createWorker: () => fake });
    try {
      const input = minimalInput();
      const pending = runner.run(input);
      const id = postedId(fake);
      fake.emitMessage({ id, kind: "result", json: comparedJson(input, 1) });
      fake.emitMessage({ id, kind: "result", json: comparedJson(input, 9) });
      const result = await pending;
      if (result.state !== "compared") throw new Error("expected a compared result");
      expect(result.requiredQuantity).toBe(1);
      expect(runner.busy).toBe(false);
    } finally {
      await runner.close();
    }
  });

  it("reports an abnormal exit without a result as a worker failure", async () => {
    const fake = new FakeComparisonWorker();
    const runner = createComparisonRunner({ timeoutMs: 10_000, createWorker: () => fake });
    try {
      const pending = runner.run(minimalInput());
      fake.emitExit(3);
      const error = await pending.catch((reason: unknown) => reason);
      expect(error).toMatchObject({ code: "comparison-worker-failed" });
      expect((error as ComparisonRunnerError).code).toBe("comparison-worker-failed");
      expect(fake.terminateCalls).toBe(0);
      expect(runner.busy).toBe(false);
    } finally {
      await runner.close();
    }
  });

  it("reports a worker error event with its message", async () => {
    const fake = new FakeComparisonWorker("resolve");
    const runner = createComparisonRunner({ timeoutMs: 10_000, createWorker: () => fake });
    try {
      const pending = runner.run(minimalInput());
      fake.emitError(new Error("authored worker crash"));
      fake.emitExit(1);
      const error = await pending.catch((reason: unknown) => reason);
      expect(error).toMatchObject({ code: "comparison-worker-failed" });
      expect((error as ComparisonRunnerError).message).toBe("authored worker crash");
      expect(fake.terminateCalls).toBe(1);
      expect(runner.busy).toBe(false);
    } finally {
      await runner.close();
    }
  });

  it("surfaces a rejected termination and still releases the runner", async () => {
    const fake = new FakeComparisonWorker("reject");
    const failures: unknown[] = [];
    const runner = createComparisonRunner({
      timeoutMs: 10_000,
      createWorker: () => fake,
      onTerminateError: (error) => failures.push(error),
    });
    try {
      const controller = new AbortController();
      const pending = runner.run(minimalInput(), controller.signal);
      controller.abort();
      await expect(pending).rejects.toMatchObject({ code: "comparison-aborted" });
      expect(failures).toEqual([fake.terminationError]);
      expect(runner.busy).toBe(false);
      expect(() => fake.emitError(new Error("late failure after rejected termination"))).not.toThrow();
    } finally {
      await runner.close();
    }
  });

  it("surfaces a synchronous termination throw and still releases the runner", async () => {
    const fake = new FakeComparisonWorker("throw");
    const failures: unknown[] = [];
    const runner = createComparisonRunner({
      timeoutMs: 10_000,
      createWorker: () => fake,
      onTerminateError: (error) => failures.push(error),
    });
    try {
      const controller = new AbortController();
      const pending = runner.run(minimalInput(), controller.signal);
      controller.abort();
      await expect(pending).rejects.toMatchObject({ code: "comparison-aborted" });
      expect(failures).toEqual([fake.terminationError]);
      expect(runner.busy).toBe(false);
      expect(() => fake.emitError(new Error("late failure after thrown termination"))).not.toThrow();
    } finally {
      await runner.close();
    }
  });

  it("rejects malformed worker input and releases busy", async () => {
    const runner = createComparisonRunner({ timeoutMs: 10_000 });
    try {
      await expect(runner.run(null as unknown as DeckBuildabilityInput)).rejects.toMatchObject({
        code: "comparison-worker-failed",
      });
      expect(runner.busy).toBe(false);
    } finally {
      await runner.close();
    }
  });
});
