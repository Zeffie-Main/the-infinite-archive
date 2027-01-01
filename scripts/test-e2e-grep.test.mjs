import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const powershell = join(process.env.SystemRoot ?? "C:\\Windows", "System32\\WindowsPowerShell\\v1.0\\powershell.exe");

// -DumpArguments prints the exact argv the script will hand to the OS, before
// any port, server or fixture side effect, so the grep pattern can be checked
// without a browser run.
function playwrightInvocation(script, ...options) {
  const result = spawnSync(
    powershell,
    [
      "-NoProfile",
      "-NonInteractive",
      "-ExecutionPolicy",
      "Bypass",
      "-File",
      join(root, "scripts", script),
      "-DumpArguments",
      ...options,
    ],
    { encoding: "utf8", timeout: 60000, windowsHide: true },
  );
  assert.equal(result.status, 0, `${script} -DumpArguments failed: ${result.stderr}`);
  return JSON.parse(result.stdout.trim());
}

test("e2e scripts hand shell metacharacters to Playwright as one unchanged argument", {
  skip: process.platform !== "win32" && "the e2e harness runs on Windows",
}, () => {
  const cases = [
    {
      script: "test-e2e.ps1",
      grep: "chromium-(desktop|mobile).*maintenance-gear",
      prefix: ["test"],
    },
    { script: "test-e2e.ps1", grep: "chromium-desktop.*a&b^c", prefix: ["test"] },
    {
      script: "test-e2e-named.ps1",
      grep: "named-chromium-(desktop|mobile).*named-collections",
      prefix: ["test", "--config"],
    },
  ];
  for (const { script, grep, prefix } of cases) {
    const argv = playwrightInvocation(script, "-Grep", grep);
    const context = `${script} with -Grep '${grep}'`;
    assert.equal(argv[0], "node.exe", `${context}: Playwright must run through node`);
    assert.match(argv[1], /[\\/]cli\.js$/, `${context}: expected Playwright's JS CLI, got '${argv[1]}'`);
    assert.ok(existsSync(argv[1]), `${context}: '${argv[1]}' does not exist`);
    assert.deepEqual(argv.slice(2, 2 + prefix.length), prefix, context);
    assert.deepEqual(argv.slice(-2), ["--grep", grep], `${context}: the pattern was split or rewritten`);
    if (prefix.includes("--config")) {
      assert.equal(argv[4], join(root, "playwright.named.config.ts"), context);
    }
  }
});

test("one part of the default lane reaches Playwright as its shard", {
  skip: process.platform !== "win32" && "the e2e harness runs on Windows",
}, () => {
  assert.deepEqual(playwrightInvocation("test-e2e.ps1", "-Shard", "2/4").slice(2), ["test", "--shard=2/4"]);
});
