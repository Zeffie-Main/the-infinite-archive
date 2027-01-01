import assert from "node:assert/strict";
import test from "node:test";
import { normalizeLifecycle, retentionDecision } from "./artifact-disposition.mjs";

const lifecycle = (overrides = {}) => ({
  ownerTicket: "IA-93",
  producer: "scripts/artifact-run.mjs",
  purpose: "verification log",
  byteBudget: 4096,
  releaseWhen: "producer-closed",
  ...overrides,
});

const entry = (overrides = {}) => ({
  state: "complete",
  status: "passed",
  bytes: 1024,
  lifecycle: lifecycle(),
  ...overrides,
});

const retired = (at = "2026-10-17T12:00:00.000Z") => ({ reason: "superseded", at });

function assertDecision(result, expectedDecision, reasonCode, budgetExceeded = false) {
  assert.deepEqual(Object.keys(result).sort(), ["budgetExceeded", "decision", "reason", "reasonCode"]);
  assert.equal(result.decision, expectedDecision, reasonCode);
  assert.equal(result.reasonCode, reasonCode);
  assert.ok(result.reason.trim().length > 0);
  assert.equal(result.budgetExceeded, budgetExceeded);
}

test("normalizeLifecycle returns a sanitized copy with optional expectedBytes", () => {
  const input = lifecycle({ ownerTicket: "  IA-93  ", expectedBytes: 2048 });
  const before = structuredClone(input);
  const normalized = normalizeLifecycle(input);

  assert.deepEqual(normalized, lifecycle({ expectedBytes: 2048 }));
  assert.notEqual(normalized, input);
  assert.deepEqual(input, before);
  assert.deepEqual(Object.keys(normalizeLifecycle(lifecycle())), [
    "ownerTicket",
    "producer",
    "purpose",
    "byteBudget",
    "releaseWhen",
  ]);
});

test("normalizeLifecycle rejects invalid metadata", () => {
  const cases = [
    ["array", []],
    ["null", null],
    ["scalar", "lifecycle"],
    ["missing owner", lifecycle({ ownerTicket: undefined })],
    ["blank owner", lifecycle({ ownerTicket: "   " })],
    ["non-string producer", lifecycle({ producer: 3 })],
    ["missing purpose", lifecycle({ purpose: undefined })],
    ["blank purpose", lifecycle({ purpose: "\t" })],
    ["zero budget", lifecycle({ byteBudget: 0 })],
    ["negative budget", lifecycle({ byteBudget: -1 })],
    ["fractional budget", lifecycle({ byteBudget: 1.5 })],
    ["unsafe budget", lifecycle({ byteBudget: Number.MAX_SAFE_INTEGER + 1 })],
    ["negative expected bytes", lifecycle({ expectedBytes: -1 })],
    ["fractional expected bytes", lifecycle({ expectedBytes: 1.5 })],
    ["undefined expected bytes", lifecycle({ expectedBytes: undefined })],
    ["expected bytes over budget", lifecycle({ expectedBytes: 4097 })],
    ["unknown release condition", lifecycle({ releaseWhen: "terminal-success" })],
    ["missing release condition", lifecycle({ releaseWhen: undefined })],
  ];
  for (const [label, value] of cases) assert.throws(() => normalizeLifecycle(value), TypeError, label);
});

test("normalizeLifecycle rejects unknown fields", () => {
  const cases = [
    ["top-level field", { ...lifecycle(), retentionClass: "authored-output" }],
    ["release field", lifecycle({ releaseAt: "2026-10-17T12:00:00.000Z" })],
    ["symbol field", Object.assign(lifecycle(), { [Symbol("extra")]: true })],
  ];
  for (const [label, value] of cases) assert.throws(() => normalizeLifecycle(value), TypeError, label);
});

test("closed producer output is ready regardless of terminal outcome", () => {
  for (const status of ["passed", "failed", "cancelled"]) {
    const result = retentionDecision(entry({ status }));
    assertDecision(result, "ready-for-deletion", "producer-closed");
  }
});

test("rolling results are ready for the caller's existing guard", () => {
  const result = retentionDecision(entry({ lifecycle: lifecycle({ releaseWhen: "rolling-results" }) }));
  assertDecision(result, "ready-for-deletion", "rolling-results");
});

test("non-complete or non-terminal entries hold", () => {
  const cases = [
    [{ state: "running" }, "not-complete"],
    [{ state: "absent" }, "not-complete"],
    [{ state: undefined }, "not-complete"],
    [{ status: "skipped" }, "not-terminal"],
    [{ status: "canceled" }, "not-terminal"],
    [{ status: undefined }, "not-terminal"],
  ];
  for (const [overrides, reasonCode] of cases) {
    const result = retentionDecision(entry(overrides));
    assertDecision(result, "hold", reasonCode);
  }
});

test("missing or invalid lifecycle holds without throwing", () => {
  const missing = entry();
  delete missing.lifecycle;
  assertDecision(retentionDecision(missing), "hold", "missing-lifecycle");

  const invalid = entry({ lifecycle: lifecycle({ releaseWhen: "forever" }) });
  const result = retentionDecision(invalid);
  assertDecision(result, "hold", "invalid-lifecycle");
  assert.match(result.reason, /releaseWhen/);

  assertDecision(retentionDecision(null), "hold", "invalid-entry");
});

test("explicit release keeps until a valid retirement is recorded", () => {
  const base = entry({ lifecycle: lifecycle({ releaseWhen: "explicit-release" }) });
  assertDecision(retentionDecision(base), "keep", "awaiting-retirement");
  assertDecision(
    retentionDecision({ ...base, retirement: { reason: "   ", at: "2026-10-17T12:00:00.000Z" } }),
    "keep",
    "awaiting-retirement",
  );
  assertDecision(
    retentionDecision({ ...base, retirement: { reason: "released", at: "yesterday" } }),
    "keep",
    "awaiting-retirement",
  );
  assertDecision(
    retentionDecision({ ...base, retirement: { reason: "released", at: "2026-10-17" } }),
    "keep",
    "awaiting-retirement",
  );
  assertDecision(
    retentionDecision({ ...base, retirement: retired("2026-10-17T12:00:00.000Z") }),
    "ready-for-deletion",
    "retirement-recorded",
  );
});

test("superseded current recovery is ready once its retirement is recorded", () => {
  const base = entry({ lifecycle: lifecycle({ releaseWhen: "current-recovery" }) });
  assertDecision(retentionDecision(base), "keep", "awaiting-retirement");
  assertDecision(
    retentionDecision({
      ...base,
      retirement: { reason: "superseded by newer verified recovery", at: retired().at },
    }),
    "ready-for-deletion",
    "retirement-recorded",
  );
});

test("budget overruns are reported without changing the retention rule", () => {
  assertDecision(retentionDecision(entry({ bytes: 4096 })), "ready-for-deletion", "producer-closed", false);
  assertDecision(retentionDecision(entry({ bytes: 5000 })), "ready-for-deletion", "producer-closed", true);
  assertDecision(
    retentionDecision(
      entry({
        bytes: 5000,
        lifecycle: lifecycle({ releaseWhen: "rolling-results" }),
      }),
    ),
    "ready-for-deletion",
    "rolling-results",
    true,
  );
  assertDecision(
    retentionDecision(entry({ lifecycle: lifecycle({ expectedBytes: 5000 }) })),
    "hold",
    "invalid-lifecycle",
    true,
  );
  assertDecision(retentionDecision(null), "hold", "invalid-entry", false);
});
