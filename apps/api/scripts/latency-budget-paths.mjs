import assert from "node:assert/strict";
import { isAbsolute, relative, resolve, sep } from "node:path";

/** The one managed fixture root the latency benchmark may write into. */
export function managedFixtureRoot(projectRoot) {
  return resolve(projectRoot, ".local/managed-artifacts/latency-budget-574");
}

/** Resolve an explicit --out (or the label-derived default) inside that root. */
export function resolveManagedOutput(projectRoot, input, label) {
  assert.match(label, /^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/u, "Label must be 1-64 letters, digits or hyphens");
  const root = managedFixtureRoot(projectRoot);
  const target = resolve(root, input ?? `report-${label}-${Date.now()}.json`);
  const relation = relative(root, target);
  assert(
    relation !== "" && relation !== ".." && !relation.startsWith(`..${sep}`) && !isAbsolute(relation),
    "Benchmark output must stay inside the managed fixture root",
  );
  return target;
}

/** A reused fixture.json must still point at this authored store and its checkpoint. */
export function assertStoredFixtureHandle(projectRoot, handle) {
  const root = managedFixtureRoot(projectRoot);
  const storedRoot = resolve(String(handle?.root ?? ""));
  const rootRelation = relative(root, storedRoot);
  assert(
    rootRelation !== "" && rootRelation !== ".." && !rootRelation.startsWith(`..${sep}`) && !isAbsolute(rootRelation),
    "Stored fixture root is outside the managed fixture root",
  );
  const checkpoint = resolve(String(handle?.checkpoint ?? ""));
  const checkpointRelation = relative(storedRoot, checkpoint);
  assert(
    checkpointRelation !== "" &&
      checkpointRelation !== ".." &&
      !checkpointRelation.startsWith(`..${sep}`) &&
      !isAbsolute(checkpointRelation),
    "Stored fixture checkpoint is outside its root",
  );
  assert.match(String(handle?.pin ?? ""), /^[a-f0-9]{64}$/u, "Stored fixture checkpoint pin must be a SHA-256");
  return { root: storedRoot, checkpoint };
}
