// A successful Electron exit is insufficient: orderly quit uses zero on startup refusal too.
export function classifyShellResult(exit, receipt, expected) {
  if (!expected || typeof expected.owner !== "string" || !expected.owner || !Number.isSafeInteger(expected.pid) || expected.pid <= 0 || !/^[a-f0-9]{64}$/u.test(expected.bootstrapSha256 ?? "")) return { status: "failed", reason: "terminal-receipt-unbound" };
  if (!exit || exit.code !== 0 || exit.signal !== null) return { status: "failed", reason: "shell-process-failed" };
  if (!receipt || typeof receipt !== "object" || Array.isArray(receipt)) return { status: "failed", reason: "terminal-receipt-missing" };
  if (receipt.format !== "archive-electron-shell-proof-v2" || receipt.owner !== expected.owner || receipt.pid !== expected.pid || receipt.bootstrapSha256 !== expected.bootstrapSha256 || receipt.normalStore !== false) return { status: "failed", reason: "terminal-receipt-unbound" };
  if (receipt.status === "failed") return { status: "failed", reason: "shell-reported-failure", stage: receipt.failure?.stage ?? receipt.stage };
  if (receipt.status !== "closed" || receipt.stage !== "quit" || receipt.quitEventCode !== 0) return { status: "failed", reason: "terminal-receipt-incomplete" };
  if (receipt.everReady !== true) return { status: "failed", reason: "shell-never-ready" };
  const terminal = receipt.sidecarTerminal;
  if (!terminal || terminal.code !== 0 || terminal.signal !== null || terminal.error) return { status: "failed", reason: "sidecar-terminal-failed" };
  return { status: "passed" };
}
