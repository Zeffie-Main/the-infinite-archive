// Pure lifecycle validation and retention decisions.
// Filesystem access, live consumers, selection, content identity, dependency
// protection, quarantine and final purge remain the caller's responsibility.

const RELEASE_WHEN = new Set(["producer-closed", "explicit-release", "rolling-results", "current-recovery"]);
const LIFECYCLE_KEYS = new Set(["ownerTicket", "producer", "purpose", "byteBudget", "releaseWhen", "expectedBytes"]);
const TERMINAL_STATUSES = new Set(["passed", "failed", "cancelled"]);

function fail(message) {
  throw new TypeError(message);
}

function isPlainObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function nonemptyString(value, path) {
  if (typeof value !== "string" || value.trim().length === 0) fail(`${path} must be a nonempty string`);
  return value.trim();
}

function safeInteger(value, path, { positive = false } = {}) {
  if (!Number.isSafeInteger(value) || value < 0 || (positive && value === 0))
    fail(`${path} must be a ${positive ? "positive" : "nonnegative"} safe integer`);
  return value;
}

function rejectUnknownKeys(value, allowed, path) {
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== "string" || !allowed.has(key)) fail(`${path} has unknown key ${JSON.stringify(String(key))}`);
  }
}

function isIsoTimestamp(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value))
    return false;
  return Number.isFinite(Date.parse(value));
}

export function normalizeLifecycle(value) {
  if (!isPlainObject(value)) fail("lifecycle must be a plain object");
  rejectUnknownKeys(value, LIFECYCLE_KEYS, "lifecycle");

  const ownerTicket = nonemptyString(value.ownerTicket, "lifecycle.ownerTicket");
  const producer = nonemptyString(value.producer, "lifecycle.producer");
  const purpose = nonemptyString(value.purpose, "lifecycle.purpose");
  const byteBudget = safeInteger(value.byteBudget, "lifecycle.byteBudget", { positive: true });
  if (!RELEASE_WHEN.has(value.releaseWhen))
    fail(`lifecycle.releaseWhen must be one of ${[...RELEASE_WHEN].join(", ")}`);

  const normalized = { ownerTicket, producer, purpose, byteBudget, releaseWhen: value.releaseWhen };
  if (Object.hasOwn(value, "expectedBytes")) {
    const expectedBytes = safeInteger(value.expectedBytes, "lifecycle.expectedBytes");
    if (expectedBytes > byteBudget) fail("lifecycle.expectedBytes cannot exceed lifecycle.byteBudget");
    normalized.expectedBytes = expectedBytes;
  }
  return normalized;
}

function computeBudgetExceeded(entry) {
  const lifecycle = isPlainObject(entry) ? entry.lifecycle : undefined;
  if (!isPlainObject(lifecycle)) return false;
  const budget = lifecycle.byteBudget;
  if (!Number.isSafeInteger(budget) || budget <= 0) return false;
  const measured = entry.bytes;
  const expected = lifecycle.expectedBytes;
  return (
    (Number.isSafeInteger(measured) && measured >= 0 && measured > budget) ||
    (Number.isSafeInteger(expected) && expected >= 0 && expected > budget)
  );
}

function decision(result, reasonCode, reason, budgetExceeded) {
  return { decision: result, reasonCode, reason, budgetExceeded };
}

export function hasRetirement(entry) {
  const retirement = entry.retirement;
  return (
    isPlainObject(retirement) &&
    typeof retirement.reason === "string" &&
    retirement.reason.trim().length > 0 &&
    isIsoTimestamp(retirement.at)
  );
}

export function retentionDecision(entry) {
  const budgetExceeded = computeBudgetExceeded(entry);
  if (!isPlainObject(entry))
    return decision("hold", "invalid-entry", "Artifact entry is not a plain object.", budgetExceeded);

  if (!Object.hasOwn(entry, "lifecycle"))
    return decision(
      "hold",
      "missing-lifecycle",
      "Artifact has no lifecycle metadata; declare owner, producer, purpose, budget and release condition.",
      budgetExceeded,
    );

  let lifecycle;
  try {
    lifecycle = normalizeLifecycle(entry.lifecycle);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return decision("hold", "invalid-lifecycle", `Artifact lifecycle metadata is invalid: ${detail}`, budgetExceeded);
  }

  if (entry.state !== "complete")
    return decision(
      "hold",
      "not-complete",
      `Artifact state ${JSON.stringify(entry.state)} is not complete; retain it for review.`,
      budgetExceeded,
    );

  if (!TERMINAL_STATUSES.has(entry.status))
    return decision(
      "hold",
      "not-terminal",
      `Artifact status ${JSON.stringify(entry.status)} is not passed, failed or cancelled.`,
      budgetExceeded,
    );

  if (lifecycle.releaseWhen === "producer-closed")
    return decision(
      "ready-for-deletion",
      "producer-closed",
      "Producer is closed; output is ready for guarded quarantine.",
      budgetExceeded,
    );

  if (lifecycle.releaseWhen === "rolling-results")
    return decision(
      "ready-for-deletion",
      "rolling-results",
      "Rolling result is ready for the caller's rolling-result guard.",
      budgetExceeded,
    );

  if (!hasRetirement(entry))
    return decision(
      "keep",
      "awaiting-retirement",
      `${lifecycle.releaseWhen} output is kept until a retirement reason and valid ISO time are recorded.`,
      budgetExceeded,
    );

  return decision(
    "ready-for-deletion",
    "retirement-recorded",
    `${lifecycle.releaseWhen} output has a recorded retirement; ready for guarded quarantine.`,
    budgetExceeded,
  );
}
