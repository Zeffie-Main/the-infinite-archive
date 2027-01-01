import { execFile, spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve, win32 } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { isPidAlive, readAppOrigin, resolveAppDataRoot } from "./live-smoke.mjs";

const exec = promisify(execFile);
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const appName = "The Infinite Archive";
const image = `${appName}.exe`;
// electron-builder's multiUser.nsh uses Software\<NSIS GUID> for InstallLocation.
const installKey = "HKCU\\Software\\1C1E0D3E-E410-4C54-A360-4C4A00745D33";

export function parseInstallLocation(output) {
  const match = /^[ \t]*InstallLocation[ \t]+REG_SZ(?:[ \t]+([^\r\n]*))?\r?$/imu.exec(output);
  if (!match) {
    if (/^[ \t]*InstallLocation[ \t]/imu.test(output)) throw new Error("InstallLocation must be a REG_SZ value.");
    return undefined;
  }
  const directory = match[1];
  if (!directory || !win32.isAbsolute(directory)) throw new Error("InstallLocation must be an absolute path.");
  return directory;
}

async function installedDirectory(localAppData) {
  const { stdout } = await exec("reg.exe", ["query", installKey, "/v", "InstallLocation", "/reg:64"], {
    timeout: 5_000,
    windowsHide: true,
  }).catch((error) => {
    if (error.code !== 1 || !/unable to find the specified registry key or value/i.test(error.stderr)) throw error;
    return { stdout: "" };
  });
  return parseInstallLocation(stdout) ?? join(localAppData, "Programs", appName);
}

export function installerPath(latest) {
  const path = latest?.path;
  if (typeof path !== "string" || !isAbsolute(path) || !/^The-Infinite-Archive-Setup-.+\.exe$/u.test(basename(path))) {
    throw new Error("Invalid installer path in .local/installer/latest.json.");
  }
  return path;
}

export function maintenanceRefusal(catalog, backup) {
  // shortcut: mirror describeMaintenance's job states until the CLI shares the shell's status reader.
  if (catalog?.refresh?.state === "running") return "A catalog update is running. Wait for it to finish and rerun.";
  if (backup?.backup?.state === "running") return "A backup is running. Wait for it to finish and rerun.";
  const stopped = ["idle", "succeeded", "failed", "cancelled"];
  if (!stopped.includes(catalog?.refresh?.state) || !stopped.includes(backup?.backup?.state)) {
    return "Cannot verify maintenance status. Wait for The Infinite Archive to finish starting and rerun.";
  }
  return null;
}

export function shutdownRefusal(stillRunning) {
  return stillRunning
    ? "The Infinite Archive did not quit. Close it (an unsaved change may be asking to stay open) and rerun."
    : null;
}

export function freshOrigin(record, startedAt, pidIsAlive) {
  return record && Date.parse(record.writtenAt) > startedAt && pidIsAlive(record.pid) ? record.origin : null;
}

export function buildRefusal(output, markerMtimeMs, newestSourceSeconds) {
  return markerMtimeMs === undefined || markerMtimeMs <= newestSourceSeconds * 1_000
    ? `${output} is older than the latest source change; run \`pnpm build\` first`
    : null;
}

export const builtOutputs = [
  {
    output: "apps/web/dist",
    marker: "apps/web/dist/index.html",
    sources: ["apps/web/src", "apps/web/index.html", "packages/shared/src"],
  },
  { output: "packages/shared/dist", marker: "packages/shared/dist/.tsbuildinfo", sources: ["packages/shared/src"] },
  { output: "packages/data/dist", marker: "packages/data/dist/.tsbuildinfo", sources: ["packages/data/src"] },
  { output: "apps/desktop/dist", marker: "apps/desktop/dist/.tsbuildinfo", sources: ["apps/desktop/src"] },
];

async function buildRefusalFor({ output, marker, sources }) {
  const [{ mtimeMs } = {}, { stdout }] = await Promise.all([
    stat(join(root, marker)).catch((error) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    }),
    exec(
      "git",
      ["log", "-1", "--format=%ct", "--", ...sources, ":(exclude,glob)**/*.test.ts", ":(exclude,glob)**/*.test.tsx"],
      { cwd: root, timeout: 10_000, windowsHide: true },
    ),
  ]);
  return buildRefusal(output, mtimeMs, Number(stdout.trim()));
}

async function assertFreshBuilds() {
  const refusals = (await Promise.all(builtOutputs.map(buildRefusalFor))).filter(Boolean);
  if (refusals.length > 0) throw new Error(refusals.join("; "));
}

function run(command, args) {
  return new Promise((done, reject) => {
    const child = spawn(command, args, { cwd: root, stdio: "inherit", windowsHide: true });
    child.once("error", reject);
    child.once("close", (code) => {
      if (code === 0) done();
      else reject(new Error(`${basename(command)} exited with code ${code ?? "unknown"}.`));
    });
  });
}

async function appIsRunning(timeout = 5_000) {
  const { stdout } = await exec("tasklist.exe", ["/FI", `IMAGENAME eq ${image}`, "/FO", "CSV", "/NH"], {
    timeout,
    windowsHide: true,
  });
  return stdout.split(/\r?\n/u).some((line) => line.toLowerCase().startsWith(`"${image.toLowerCase()}",`));
}

async function closeApp(executable) {
  if (!(await appIsRunning(30_000))) return;
  const deadline = Date.now() + 60_000;
  await launch(executable, ["--quit"]);
  let running = true;
  while (running && Date.now() < deadline) {
    running = await appIsRunning(Math.min(5_000, Math.max(1, deadline - Date.now())));
    if (running && Date.now() < deadline) await delay(Math.min(1_000, deadline - Date.now()));
  }
  const refusal = shutdownRefusal(running);
  if (refusal) throw new Error(refusal);
}

async function getStatus(origin, path) {
  const response = await fetch(`${origin}${path}`, { redirect: "error", signal: AbortSignal.timeout(2_000) });
  if (!response.ok) throw new Error(`${path} answered HTTP ${response.status}`);
  return response.json();
}

async function checkMaintenance(record) {
  if (!record || !isPidAlive(record.pid)) return;
  const [catalog, backup] = await Promise.allSettled([
    getStatus(record.origin, "/api/catalog/status"),
    getStatus(record.origin, "/api/system/backup/status"),
  ]);
  const refusal = maintenanceRefusal(
    catalog.status === "fulfilled" ? catalog.value : undefined,
    backup.status === "fulfilled" ? backup.value : undefined,
  );
  if (refusal) throw new Error(refusal);
}

function launch(executable, args = []) {
  return new Promise((done, reject) => {
    const child = spawn(executable, args, { cwd: dirname(executable), detached: true, stdio: "ignore" });
    child.once("error", reject);
    child.once("spawn", () => {
      child.unref();
      done();
    });
  });
}

async function waitForOrigin(dataRoot, startedAt) {
  const deadline = startedAt + 200_000;
  while (Date.now() < deadline) {
    const origin = freshOrigin(readAppOrigin(dataRoot, readFileSync), startedAt, isPidAlive);
    if (origin) {
      const response = await fetch(`${origin}/api/health`, {
        redirect: "error",
        signal: AbortSignal.timeout(Math.min(2_000, Math.max(1, deadline - Date.now()))),
      }).catch(() => null);
      await response?.body?.cancel();
      if (response?.status === 200) return origin;
    }
    if (Date.now() < deadline) await delay(Math.min(1_000, deadline - Date.now()));
  }
  throw new Error(`The Infinite Archive did not publish a healthy app-origin.json in ${dataRoot} within 200 seconds.`);
}

async function main() {
  if (process.platform !== "win32") throw new Error("Local desktop installs require Windows.");
  const { LOCALAPPDATA: localAppData } = process.env;
  if (!localAppData || !isAbsolute(localAppData)) throw new Error("LOCALAPPDATA is required for the local install.");
  const dataRoot = resolveAppDataRoot(process.env);

  await assertFreshBuilds();
  await run(process.execPath, [join(root, "apps", "desktop", "scripts", "build-installer.mjs")]);
  const latest = JSON.parse(await readFile(join(root, ".local", "installer", "latest.json"), "utf8"));
  const installer = installerPath(latest);
  const executable = join(await installedDirectory(localAppData), image);
  await checkMaintenance(readAppOrigin(dataRoot, readFileSync));
  await closeApp(executable);
  await run(installer, ["/S"]);

  const startedAt = Date.now();
  await launch(executable);
  console.log(await waitForOrigin(dataRoot, startedAt));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(`Local desktop install failed: ${error.message}`);
    process.exitCode = 1;
  });
}
