import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdirSync, mkdtempSync, copyFileSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { spawn } from "node:child_process";
import { createServer } from "node:net";

const root = resolve(import.meta.dirname, "..");
const quote = (value) => `'${value.replaceAll("'", "''")}'`;
async function freePort() {
  const server = createServer();
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const port = server.address().port;
  await new Promise((done) => server.close(done));
  return port;
}
async function capture(script, environment = {}) {
  const child = spawn("pwsh.exe", ["-NoProfile", "-File", script], {
    env: { ...process.env, ...environment },
    windowsHide: true,
  });
  let stdout = "",
    stderr = "";
  child.stdout.on("data", (bytes) => {
    stdout += bytes;
  });
  child.stderr.on("data", (bytes) => {
    stderr += bytes;
  });
  let timer;
  const closed = new Promise((done, reject) => {
    child.on("error", reject);
    child.on("close", (code) => done({ code, stdout, stderr }));
  });
  try {
    return await Promise.race([
      closed,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Captured caller did not close: ${stdout}\n${stderr}`)), 45000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

test("captured launcher releases pipes while isolated HTTP service survives, reuses and stops", {
  skip: process.platform !== "win32",
}, async () => {
  const evidence = join(root, ".local", "launcher-service-tests");
  mkdirSync(evidence, { recursive: true });
  const fixture = mkdtempSync(join(evidence, "authored space 'quote-"));
  mkdirSync(join(fixture, "scripts"));
  mkdirSync(join(fixture, "apps/api/dist"), { recursive: true });
  writeFileSync(join(fixture, "package.json"), JSON.stringify({ type: "commonjs" }));
  for (const name of ["launch.ps1", "launcher-ownership.ps1", "launcher-service.ps1", "application-selection.mjs"])
    copyFileSync(join(root, "scripts", name), join(fixture, "scripts", name));
  writeFileSync(
    join(fixture, "scripts/start-api.mjs"),
    `import {spawn} from 'node:child_process';import {resolve} from 'node:path';const child=spawn(process.execPath,[resolve('apps/api/dist/index.js')],{stdio:'inherit'});child.on('exit',code=>process.exit(code??1));`,
  );
  writeFileSync(
    join(fixture, "apps/api/dist/index.js"),
    `const fs=require('node:fs');const http=require('node:http');fs.writeFileSync(${JSON.stringify(join(fixture, "service.pid"))},String(process.pid));if(process.env.LAUNCHER_TEST_FAIL==='1')throw new Error('Authored startup failure');http.createServer((req,res)=>{res.setHeader('connection','close');res.setHeader('content-type',req.url==='/api/health'?'application/json':'text/html');res.end(req.url==='/api/health'?JSON.stringify({service:'mtg-tool',status:'ok',cwd:process.cwd(),marker:process.env.LAUNCHER_TEST_MARKER}):'<html>Authored fixture</html>')}).listen(Number(process.env.MTG_TOOL_PORT),'127.0.0.1');`,
  );
  const port = await freePort();
  const environment = {
    MTG_TOOL_DATABASE_PATH: join(fixture, "authored.sqlite"),
    LAUNCHER_TEST_MARKER: "inherited-test-value",
  };
  let sequence = 0;
  async function launch(mode, extraEnvironment = {}) {
    const script = join(fixture, `caller-${sequence++}.ps1`);
    writeFileSync(
      script,
      `& powershell.exe -NoProfile -ExecutionPolicy Bypass -File ${quote(join(fixture, "scripts/launch.ps1"))} -Mode ${mode} -NoBrowser -ApiPort ${port} -TimeoutSeconds 15\n$launcherCode = $LASTEXITCODE\nWrite-Output 'CONTROLLER_RETURNED'\nexit $launcherCode`,
    );
    return capture(script, { ...environment, ...extraEnvironment });
  }
  // Cleanup only this randomly named fixture's exact argv/creation snapshots.
  // Never kill a tree, stop a default port, or load a private selection.
  const cleanup = join(fixture, "cleanup.ps1");
  writeFileSync(
    cleanup,
    `$root = ${quote(fixture)}
$items = @(Get-CimInstance Win32_Process | Where-Object {
  if ($_.ProcessId -eq $PID -or -not $_.CommandLine) { return $false }
  if ($_.CommandLine.Contains($root)) { return $true }
  if ($_.Name -eq 'powershell.exe' -and $_.CommandLine -match '-EncodedCommand ([A-Za-z0-9+/=]+)') {
    return [Text.Encoding]::Unicode.GetString([Convert]::FromBase64String($Matches[1])).Contains($root)
  }
  return $false
})
foreach($item in $items) {
  $fresh = Get-CimInstance Win32_Process -Filter "ProcessId = $($item.ProcessId)"
  if ($fresh -and $fresh.CreationDate -eq $item.CreationDate -and $fresh.CommandLine -ceq $item.CommandLine) { Stop-Process -Id $item.ProcessId -Force }
}`,
  );
  try {
    const started = await launch("Prod");
    assert.equal(started.code, 0, JSON.stringify(started));
    assert.match(started.stdout, /is ready/);
    assert.match(started.stdout, /CONTROLLER_RETURNED/);
    const servicePid = Number(readFileSync(join(fixture, "service.pid"), "utf8"));
    process.kill(servicePid, 0);
    const health = await (await fetch(`http://127.0.0.1:${port}/api/health`)).json();
    assert.equal(health.marker, environment.LAUNCHER_TEST_MARKER);
    assert.equal(health.cwd, fixture);
    const reused = await launch("Prod");
    assert.equal(reused.code, 0, JSON.stringify(reused));
    assert.match(reused.stdout, /Reusing the running/);
    assert.equal(Number(readFileSync(join(fixture, "service.pid"), "utf8")), servicePid);
    assert.equal((await fetch(`http://127.0.0.1:${port}/`)).status, 200);
    const stopped = await launch("Stop");
    assert.equal(stopped.code, 0, JSON.stringify(stopped));
    await assert.rejects(fetch(`http://127.0.0.1:${port}/api/health`));
    const failure = await launch("Prod", { LAUNCHER_TEST_FAIL: "1" });
    assert.notEqual(failure.code, 0);
    assert.match(failure.stdout, /could not start/);
    assert.match(failure.stdout, /CONTROLLER_RETURNED/);
    await assert.rejects(fetch(`http://127.0.0.1:${port}/api/health`));
    const nativeFailure = join(fixture, "native-failure.ps1");
    writeFileSync(
      nativeFailure,
      `. ${quote(join(fixture, "scripts/launcher-service.ps1"))}\ntry { Start-LauncherServiceProcess 'ZQB4AGkAdAA=' ${quote(join(fixture, "absent-directory"))}; exit 0 } catch { Write-Output $_.Exception.InnerException.GetType().Name; exit 1 }`,
    );
    const nativeFailed = await capture(nativeFailure);
    assert.notEqual(nativeFailed.code, 0);
    assert.match(nativeFailed.stdout, /Win32Exception/);
    writeFileSync(
      join(fixture, "receipt.json"),
      JSON.stringify({ port, servicePid, health, started, reused, stopped, failure }, null, 2),
    );
  } finally {
    const cleaned = await capture(cleanup);
    assert.equal(cleaned.code, 0, JSON.stringify(cleaned));
    assert.equal(existsSync(join(fixture, ".local/application-selection.json")), false);
  }
});
