// Explicit authored deployment probe. No normal-store discovery, installer or service registration.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { classifyShellResult } from "./runtime-shell-result.mjs";
import { verifyRuntimeBundle } from "./runtime-bundle-integrity.mjs";

const [electronText, bundleText, inputText, stateText, ...extra] = process.argv.slice(2);
assert(
  electronText && bundleText && inputText && stateText && !extra.length,
  "Expected Electron executable, runtime bundle, authored input and absent state directory",
);
const electron = resolve(electronText),
  bundle = resolve(bundleText),
  inputFile = resolve(inputText),
  state = resolve(stateText);
const checkout = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const input = JSON.parse(await readFile(inputFile, "utf8"));
assert.equal(input.format, "archive-authored-runtime-input-v1");
assert(
  typeof input.root === "string" && resolve(input.root).includes(`${sep}.local${sep}named-collection-api${sep}`),
  "Authored fixture root required",
);
assert.equal(resolve(input.checkpoint), join(resolve(input.root), "named-upgrade/restoration.json"));
assert.match(input.pin, /^[a-f0-9]{64}$/u);
if (input.reviewDeckId !== undefined)
  assert.match(input.reviewDeckId, /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u);
if (existsSync(join(checkout, ".git")) && process.env.ARCHIVE_ARTIFACT_CHILD !== process.argv[1]) {
  const { runManagedProducer } = await import("./artifact-run.mjs");
  process.exit(
    await runManagedProducer({
      path: state,
      kind: "shell-proof",
      group: "shell-rehearsal",
      dependencies: [bundle, electron, inputFile, input.root],
    }),
  );
}
const bundleIntegrity = await verifyRuntimeBundle(bundle);
await mkdir(state); // Refuse existing state and stale receipts; retain failed proof directories.
await writeFile(join(state, "bundle-integrity.json"), JSON.stringify(bundleIntegrity, null, 2) + "\n", { flag: "wx" });
const source = await readFile(join(dirname(fileURLToPath(import.meta.url)), "runtime-shell-proof.cjs"));
const bootstrap = join(state, "bootstrap.cjs"),
  bootstrapSha256 = createHash("sha256").update(source).digest("hex"),
  owner = randomUUID();
await writeFile(bootstrap, source, { flag: "wx" });
const jobSpec = join(state, "job-spec.json");
await writeFile(
  jobSpec,
  JSON.stringify({
    format: "archive-owned-job-spec-v1",
    owner,
    executable: electron,
    arguments: [bootstrap, bundle, inputFile, state],
    state,
    timeoutSeconds: 120,
  }) + "\n",
  { flag: "wx" },
);
const powershell = join(process.env.SystemRoot, "System32/WindowsPowerShell/v1.0/powershell.exe");
const child = spawn(
  powershell,
  [
    "-NoProfile",
    "-NonInteractive",
    "-ExecutionPolicy",
    "Bypass",
    "-File",
    join(dirname(fileURLToPath(import.meta.url)), "runtime-job.ps1"),
    "-SpecPath",
    jobSpec,
  ],
  {
    cwd: state,
    windowsHide: true,
    env: {
      SystemRoot: process.env.SystemRoot,
      WINDIR: process.env.WINDIR,
      TEMP: state,
      TMP: state,
      PATH: join(process.env.SystemRoot, "System32"),
      MTG_SHELL_PROOF_OWNER: owner,
    },
    stdio: ["pipe", "pipe", "pipe"],
  },
);
let log = "",
  timedOut = false;
const append = (bytes) => {
  log = (log + bytes.toString()).slice(-1024 * 1024);
};
child.stdout.on("data", append);
child.stderr.on("data", append);
// This is an operator-run internal probe. A successful hidden window remains open
// until its owner closes it; the bounded proof window cannot outlive this timeout.
// Killing only this retained supervisor closes the non-inherited Job Object
// handle, which contains its brand-new suspended root and descendants.
const timer = setTimeout(() => {
  timedOut = true;
  child.kill();
}, 150000);
let exit;
try {
  exit = await new Promise((done, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => done({ code, signal }));
  });
} catch (error) {
  exit = { code: null, signal: null, spawnError: { code: error.code, message: error.message } };
} finally {
  clearTimeout(timer);
}
await writeFile(join(state, "launcher.log"), log, { flag: "wx" });
let receipt, job, started;
try {
  receipt = JSON.parse(await readFile(join(state, "shell-status.json"), "utf8"));
  job = JSON.parse(await readFile(join(state, "job-result.json"), "utf8"));
  started = JSON.parse(await readFile(join(state, "job-started.json"), "utf8"));
} catch {
  /* Missing/malformed evidence is a refusal. */
}
let result = classifyShellResult({ code: job?.exitCode, signal: null }, receipt, {
  owner,
  pid: started?.pid,
  bootstrapSha256,
});
if (
  exit.code !== 0 ||
  exit.signal !== null ||
  job?.format !== "archive-owned-job-result-v1" ||
  job.owner !== owner ||
  job.status !== "closed" ||
  !job.assignedBeforeResume ||
  job.processId !== started?.pid ||
  job.remainingProcesses !== 0 ||
  job.timedOut ||
  job.forcedDescendants ||
  job.controllerLost ||
  started?.format !== "archive-owned-job-start-v1" ||
  started.owner !== owner ||
  !started.assignedBeforeResume
)
  result = { status: "failed", reason: "contained-job-failed" };
if (timedOut) result = { status: "failed", reason: "shell-proof-deadline" };
if (
  createHash("sha256")
    .update(await readFile(bootstrap))
    .digest("hex") !== bootstrapSha256
)
  result = { status: "failed", reason: "bootstrap-changed" };
await writeFile(
  join(state, "launcher-result.json"),
  JSON.stringify(
    {
      format: "archive-shell-launch-result-v1",
      ...result,
      exit,
      supervisorPid: child.pid,
      pid: started?.pid,
      bootstrapSha256,
      owner,
    },
    null,
    2,
  ) + "\n",
  { flag: "wx" },
);
console.log(JSON.stringify(result));
process.exitCode = result.status === "passed" ? 0 : 1;
