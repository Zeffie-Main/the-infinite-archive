import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";

const supported = process.platform === "win32" && process.arch === "x64";
const supervisorScript = fileURLToPath(new URL("./runtime-job.ps1", import.meta.url));
const powershell = join(process.env.SystemRoot ?? "C:/Windows", "System32/WindowsPowerShell/v1.0/powershell.exe");
const actorSource = `import {spawn} from 'node:child_process';
import {writeFileSync,existsSync} from 'node:fs';
import {join} from 'node:path';
const [mode,state,...extra]=process.argv.slice(2);
writeFileSync(join(state,mode+'.pid'),String(process.pid));
if(mode==='echo'){writeFileSync(join(state,'argv.json'),JSON.stringify(extra));}
else if(mode==='leaf'){setInterval(()=>{},1000);}
else{spawn(process.execPath,[process.argv[1],'leaf',state],{stdio:'ignore',windowsHide:true,detached:true}).unref();
const check=setInterval(()=>{if(existsSync(join(state,'leaf.pid'))&&mode==='orphan'){clearInterval(check);process.exit(0);}},10);}
`;
const readJson = async path => JSON.parse(await readFile(path, "utf8"));
async function until(work, ms = 10000) {
  const end = Date.now() + ms;
  for (;;) {
    const result = await work();
    if (result) return result;
    assert(Date.now() < end, "Bounded runtime proof wait expired");
    await delay(25);
  }
}
function inventory(state) {
  const marker = Buffer.from(state.replaceAll("\\", "/").toLowerCase()).toString("base64");
  const script = `$marker=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${marker}')); $found=@(Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction Stop | Where-Object { $_.CommandLine -and $_.CommandLine.Replace('\\','/').ToLowerInvariant().Contains($marker) } | Select-Object -ExpandProperty ProcessId); ConvertTo-Json -InputObject $found -Compress`;
  const result = spawnSync(powershell, ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], { windowsHide: true, encoding: "utf8", timeout: 15000 });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout.trim());
}
async function withCase(work) {
  const state = await mkdtemp(join(tmpdir(), "archive-runtime-job-"));
  let child, ended;
  try {
    const actor = join(state, "actor.mjs");
    await writeFile(actor, actorSource, { flag: "wx" });
    const start = async (mode, { args = [], timeoutSeconds = 20, executable = process.execPath } = {}) => {
      const owner = randomUUID();
      const specPath = join(state, "job-spec.json");
      await writeFile(specPath, JSON.stringify({ format: "archive-owned-job-spec-v1", executable, arguments: [actor, mode, state, ...args], state, owner, timeoutSeconds }), { flag: "wx" });
      child = spawn(powershell, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", supervisorScript, "-SpecPath", specPath], { cwd: state, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
      let log = "";
      child.stdout.on("data", bytes => { log += bytes; });
      child.stderr.on("data", bytes => { log += bytes; });
      ended = new Promise((done, reject) => { child.once("error", reject); child.once("close", (code, signal) => done({ code, signal, log })); });
      return { owner, child, ended };
    };
    await work({ state, start, until: work => until(work) });
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) {
      child.stdin.end();
      await Promise.race([ended, delay(12000, undefined, { ref: false }).then(() => { throw new Error("Job cancellation failed; retain fixture " + state); })]);
    }
    const remaining = inventory(state);
    assert.deepEqual(remaining, [], "Owned child processes remain; retain fixture " + state);
    const target = resolve(state), parent = resolve(tmpdir());
    assert(target.startsWith(parent + sep) && basename(target).startsWith("archive-runtime-job-"), "Cleanup escaped owned temporary root");
    await rm(target, { recursive: true });
  }
}

test("native job preserves Unicode, empty arguments, quotes and trailing slashes without a shell", { skip: !supported, timeout: 30000 }, () => withCase(async ({ state, start }) => {
  const args = ["", "two words", "æ日本語🜁", 'a"b', "slash\\", 'two\\\\"quoted', '$(literal) & | < >'];
  const run = await start("echo", { args });
  const exit = await run.ended;
  assert.equal(exit.code, 0, exit.log);
  const receipt = await readJson(join(state, "job-result.json"));
  assert.equal(receipt.owner, run.owner); assert.equal(receipt.assignedBeforeResume, true);
  assert.equal(receipt.remainingProcesses, 0); assert.equal(receipt.controllerLost, false);
  assert.deepEqual(await readJson(join(state, "argv.json")), args);
}));
test("a root exit with a deliberately retained child fails and drains only the job", { skip: !supported, timeout: 30000 }, () => withCase(async ({ state, start }) => {
  const run = await start("orphan");
  const exit = await run.ended;
  assert.equal(exit.code, 1, exit.log);
  const receipt = await readJson(join(state, "job-result.json"));
  assert.equal(receipt.exitCode, 0); assert.equal(receipt.forcedDescendants, true);
  assert.equal(receipt.status, "failed"); assert.equal(receipt.remainingProcesses, 0);
}));
test("deadline kills the owned root and its child with explicit failure evidence", { skip: !supported, timeout: 30000 }, () => withCase(async ({ state, start }) => {
  const run = await start("keep", { timeoutSeconds: 2 });
  assert.equal((await run.ended).code, 1);
  const receipt = await readJson(join(state, "job-result.json"));
  assert.equal(receipt.timedOut, true); assert.equal(receipt.remainingProcesses, 0);
}));
test("controller pipe loss terminates the job without adopting or killing an existing PID", { skip: !supported, timeout: 30000 }, () => withCase(async ({ state, start, until }) => {
  const run = await start("keep");
  await until(async () => { try { return await readFile(join(state, "leaf.pid"), "utf8"); } catch (error) { if (error.code === "ENOENT") return false; throw error; } });
  run.child.stdin.end();
  assert.equal((await run.ended).code, 1);
  const receipt = await readJson(join(state, "job-result.json"));
  assert.equal(receipt.controllerLost, true); assert.equal(receipt.remainingProcesses, 0);
}));
test("native supervisor termination closes its job handle and kills the whole tree", { skip: !supported, timeout: 30000 }, () => withCase(async ({ state, start, until }) => {
  const run = await start("keep");
  await until(async () => { try { return await readFile(join(state, "leaf.pid"), "utf8"); } catch (error) { if (error.code === "ENOENT") return false; throw error; } });
  assert(run.child.kill());
  const exit = await run.ended;
  assert(exit.signal || exit.code !== 0);
  await until(async () => inventory(state).length === 0);
}));
test("missing executable refuses before resume and leaves no process", { skip: !supported, timeout: 30000 }, () => withCase(async ({ state, start }) => {
  const run = await start("echo", { executable: join(state, "absent.exe") });
  assert.equal((await run.ended).code, 1);
  const receipt = await readJson(join(state, "job-result.json"));
  assert.equal(receipt.status, "failed"); assert.equal(receipt.stage, "native-job");
}));
