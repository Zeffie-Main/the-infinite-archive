import assert from "node:assert/strict";
import { test } from "node:test";
import { classifyShellResult } from "./runtime-shell-result.mjs";

const expected = { owner: "authored-owner", pid: 42, bootstrapSha256: "a".repeat(64) };
const exited = { code: 0, signal: null };
const receipt = () => ({ format: "archive-electron-shell-proof-v2", ...expected, normalStore: false, status: "closed", stage: "quit", quitEventCode: 0, everReady: true, sidecarTerminal: { code: 0, signal: null } });

test("requires a complete bound terminal receipt and clean sidecar exit", () => {
  assert.deepEqual(classifyShellResult(exited, receipt(), expected), { status: "passed" });
});
test("orderly zero process exit does not turn a startup refusal into success", () => {
  for (const stage of ["preflight", "starting-sidecar", "sidecar-exit", "drain"]) {
    const failed = { ...receipt(), status: "failed", failure: { stage } };
    assert.deepEqual(classifyShellResult(exited, failed, expected), { status: "failed", reason: "shell-reported-failure", stage });
  }
});
test("closing a never-ready startup cannot certify a successful application launch", () => {
  for (const everReady of [false, undefined, "true"]) assert.equal(classifyShellResult(exited, { ...receipt(), everReady }, expected).reason, "shell-never-ready");
});
test("missing, unbound, stale, malformed and incomplete evidence refuses", () => {
  for (const malformed of [null, undefined, [], "passed", {}, { ...receipt(), status: "ready" }, { ...receipt(), stage: "quitting" }]) assert.equal(classifyShellResult(exited, malformed, expected).status, "failed");
  for (const key of ["owner", "pid", "bootstrapSha256", "format", "normalStore"]) assert.equal(classifyShellResult(exited, { ...receipt(), [key]: "different" }, expected).reason, "terminal-receipt-unbound");
  for (const invalid of [undefined, {}, { ...expected, pid: undefined }, { ...expected, pid: 0 }, { ...expected, bootstrapSha256: "not-a-hash" }]) assert.equal(classifyShellResult(exited, receipt(), invalid).status, "failed");
});
test("crash, force termination, unsuccessful sidecar and missing terminal never pass", () => {
  for (const exit of [{ code: 1, signal: null }, { code: null, signal: "SIGTERM" }, undefined]) assert.equal(classifyShellResult(exit, receipt(), expected).reason, "shell-process-failed");
  for (const terminal of [undefined, { code: 1, signal: null }, { code: null, signal: "SIGTERM" }, { code: 0, signal: null, error: "spawn failed" }]) assert.equal(classifyShellResult(exited, { ...receipt(), sidecarTerminal: terminal }, expected).reason, "sidecar-terminal-failed");
});
