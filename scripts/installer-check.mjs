// End-to-end acceptance for the per-user NSIS installer (#777). Everything runs
// against ticket scratch: a temp install folder, an isolated data root and the
// app's own free loopback port. No real Scryfall data, live app or user profile
// is touched; a pre-existing desktop/Start-menu shortcut is backed up and put back.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, lstat, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { describeInstaller, runtimeNodeFile, verifyRuntimeBundle } from "./runtime-bundle-integrity.mjs";

const appName = "The Infinite Archive";
const appExecutable = `${appName}.exe`;
const uninstallExecutable = `Uninstall ${appName}.exe`;
const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** The last loopback port the shell logged; the shell chooses it, not the check. */
export function parseLoggedPort(log) {
  const matches = [...log.matchAll(/^.*?\bport (\d+)\s*$/gmu)];
  assert(matches.length > 0, "desktop.log named no loopback port");
  const port = Number(matches.at(-1)[1]);
  assert(Number.isInteger(port) && port >= 1 && port <= 65_535, `desktop.log named invalid port ${port}`);
  return port;
}

/** The installer ships the app and rules profile, never a catalog or collection. */
export function assertNoCardData(paths) {
  for (const path of paths) {
    assert(!/\.(?:sqlite|sqlite3|db)(?:-|$)/iu.test(path), `Card database shipped: ${path}`);
    assert(!/(?:^|\/)Every Card\.csv$/iu.test(path), `Private collection CSV shipped: ${path}`);
    assert(!/(?:^|\/)scryfall-bulk(?:\/|$)/iu.test(path), `Scryfall bulk fixture shipped: ${path}`);
  }
}

function run(file, args, { cwd, env = process.env, timeout = 120_000 } = {}) {
  return new Promise((done, reject) => {
    const child = spawn(file, args, {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "",
      stderr = "";
    child.stdout.on("data", (bytes) => (stdout += bytes.toString()));
    child.stderr.on("data", (bytes) => (stderr += bytes.toString()));
    const timer = setTimeout(() => child.kill(), timeout);
    child.once("error", reject);
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      done({ code, signal, stdout, stderr });
    });
  });
}

async function waitFor(check, timeout, label) {
  const deadline = Date.now() + timeout;
  let last;
  while (Date.now() < deadline) {
    try {
      const value = await check();
      if (value) return value;
    } catch (error) {
      last = error;
    }
    await delay(250);
  }
  throw new Error(`Timed out waiting for ${label}${last ? `: ${last.message}` : ""}`);
}

async function pathExists(path) {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

/** Cleanup may remove only the three short-path dirs or a path inside the check scratch. */
export function assertRemovablePath(scratch, shortPaths, path) {
  const inside = relative(scratch, path);
  const withinScratch = inside !== "" && inside !== ".." && !inside.startsWith(`..${sep}`) && !isAbsolute(inside);
  assert(shortPaths.includes(path) || withinScratch, `Refusing to remove ${path}`);
}

async function walk(root, base = root) {
  const files = [];
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const absolute = join(root, entry.name);
    if (entry.isDirectory()) files.push(...(await walk(absolute, base)));
    else files.push(relative(base, absolute).replaceAll("\\", "/"));
  }
  return files;
}

async function inventory(root) {
  const records = [];
  for (const path of (await walk(root)).sort()) {
    const bytes = await readFile(join(root, path));
    records.push({ path, size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") });
  }
  return records;
}

function start(file, args, options) {
  // windowsHide sets STARTF_USESHOWWINDOW/SW_HIDE, which overrides the app's
  // first window.show(); a GUI launch must stay visible or it cannot be closed.
  const child = spawn(file, args, { ...options, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "",
    stderr = "";
  child.stdout.on("data", (bytes) => (stdout += bytes.toString()));
  child.stderr.on("data", (bytes) => (stderr += bytes.toString()));
  const exited = new Promise((done, reject) => {
    child.once("error", reject);
    child.once("exit", (code, signal) => done({ code, signal }));
  });
  return { child, exited, output: () => `${stdout}${stderr}`.trim() };
}

const latestInstallerFile = join(repositoryRoot, ".local", "installer", "latest.json");

function artifactVersion(path) {
  const match = /The-Infinite-Archive-Setup-(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\.exe$/u.exec(path);
  assert(match, `Installer name carries no version: ${path}`);
  return match[1];
}

/** The installer check builds a higher-version artifact without editing package.json. */
export function nextPatchVersion(version) {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z.-]+)?$/u.exec(version);
  assert(match, `Installer version is not semver: ${version}`);
  return `${match[1]}.${match[2]}.${Number(match[3]) + 1}`;
}

async function buildUpgradeInstaller(version) {
  const next = nextPatchVersion(version);
  const built = await run(
    process.execPath,
    [join(repositoryRoot, "apps", "desktop", "scripts", "build-installer.mjs"), "--version", next],
    {
      cwd: repositoryRoot,
      timeout: 600_000,
    },
  );
  assert.equal(built.code, 0, `Upgrade installer build failed (${built.code}): ${built.stderr}`);
  const latest = JSON.parse(await readFile(latestInstallerFile, "utf8"));
  assert.equal(latest.version, next, "The upgrade installer build reported another version");
  const path = resolve(latest.path);
  assert(await pathExists(path), `Upgrade installer not found: ${path}`);
  assert.equal(artifactVersion(path), next);
  return { path, version: next };
}

async function installerPath() {
  const explicit = process.argv.indexOf("--installer");
  if (explicit > 0) {
    const path = resolve(process.argv[explicit + 1]);
    assert(await pathExists(path), `Installer not found: ${path}`);
    const latest = (await pathExists(latestInstallerFile))
      ? JSON.parse(await readFile(latestInstallerFile, "utf8"))
      : undefined;
    const version =
      latest?.path === path && typeof latest?.version === "string" ? latest.version : artifactVersion(path);
    return { path, version };
  }
  if (await pathExists(latestInstallerFile)) {
    const latest = JSON.parse(await readFile(latestInstallerFile, "utf8"));
    const path = resolve(latest.path);
    assert(await pathExists(path), `Installer not found: ${path}`);
    return { path, version: typeof latest.version === "string" ? latest.version : artifactVersion(path) };
  }
  const directory = join(repositoryRoot, ".local", "installer");
  const candidates = (await pathExists(directory))
    ? (await walk(directory)).filter((path) => path.endsWith(".exe"))
    : [];
  assert(candidates.length === 1, "Run pnpm desktop:installer first, or pass --installer <path>");
  const path = join(directory, candidates[0]);
  return { path, version: artifactVersion(path) };
}

export async function installerCheck() {
  const stamp = new Date().toISOString().replace(/[:.]/gu, "-");
  const scratch = join(repositoryRoot, ".local", "installer-check", stamp);
  // Keep the install path short: the bundle's deepest vendor path is over 200
  // characters and Windows cannot create it under a long test-folder prefix.
  const install = resolve(dirname(repositoryRoot), "..", "i");
  const secondInstall = resolve(dirname(repositoryRoot), "..", "ir");
  const dataRoot = join(scratch, "data");
  const profile = join(scratch, "profile");
  // NSIS extracts into $TEMP first; a long temp prefix breaks the deepest paths.
  const installerTemp = resolve(dirname(repositoryRoot), "..", "t");
  const appTemp = join(scratch, "app-temp");
  const shortcutBackup = join(scratch, "shortcuts-backup");
  const report = {
    format: "archive-installer-check-v1",
    status: "running",
    steps: [],
    limits: [
      "The shell does not hash its installed bundle on every launch; installer-check runs the pre-launch inventory and desktop:installer verifies the staged bundle before packaging.",
      "Silent install-over-running refusal reports its reason in $TEMP rather than opening a dialog; the interactive installer shows the same message in a message box.",
    ],
  };
  const step = (name, detail = {}) => report.steps.push({ name, ok: true, ...detail });
  const record = async () => {
    await mkdir(scratch, { recursive: true });
    await writeFile(join(scratch, "report.json"), `${JSON.stringify(report, null, 2)}\n`);
  };

  const installer = await installerPath();
  const installerInfo = await describeInstaller(installer.path);
  report.installer = { ...installerInfo, version: installer.version };
  report.install = install;
  report.dataRoot = dataRoot;

  const desktopLink = join(process.env.USERPROFILE ?? "", "Desktop", `${appName}.lnk`);
  const startMenuLink = join(
    process.env.APPDATA ?? "",
    "Microsoft",
    "Windows",
    "Start Menu",
    "Programs",
    `${appName}.lnk`,
  );
  const realDataRoot = join(process.env.LOCALAPPDATA ?? "", appName);
  const defaultInstall = join(process.env.LOCALAPPDATA ?? "", "Programs", appName);
  const shortcuts = [];
  let app;
  let installed = false;
  let uninstalled = false;

  // The launch environment keeps the profile and app temp isolated. Without
  // MTG_TOOL_DATA_ROOT the shell uses <LOCALAPPDATA>\The Infinite Archive, the
  // same root the uninstaller keeps or removes.
  const baseEnvironment = {
    SystemRoot: process.env.SystemRoot,
    WINDIR: process.env.WINDIR,
    TEMP: appTemp,
    TMP: appTemp,
    LOCALAPPDATA: profile,
    APPDATA: profile,
    USERPROFILE: profile,
    PATH: [
      join(process.env.SystemRoot ?? "", "System32"),
      join(process.env.SystemRoot ?? "", "System32", "WindowsPowerShell", "v1.0"),
    ].join(";"),
  };
  const appEnvironment = { ...baseEnvironment, MTG_TOOL_DATA_ROOT: dataRoot };

  const installApp = async (installerFile = installer.path, label = "Silent install") => {
    const installRun = await run(installerFile, ["/S", `/D=${install}`], {
      env: { ...process.env, TEMP: installerTemp, TMP: installerTemp },
      timeout: 180_000,
    });
    assert.equal(installRun.code, 0, `${label} failed (${installRun.code}): ${installRun.stderr}`);
    await waitFor(() => pathExists(join(install, appExecutable)), 30_000, "installed app executable");
    installed = true;
    uninstalled = false;
    assert(await pathExists(join(install, uninstallExecutable)), "The uninstaller was not installed");
    return installRun.code;
  };

  const launchInstalled = async (environment, root, { firstRun = true } = {}) => {
    const logFile = join(root, "logs", "desktop.log");
    // The log accumulates across launches; only this launch's lines may satisfy the wait.
    const logStart = (await readFile(logFile, "utf8").catch(() => "")).length;
    app = start(join(install, appExecutable), [], { cwd: install, env: environment });
    const log = await waitFor(
      async () => {
        if (app.child.exitCode !== null) throw new Error(`The app exited before its log: ${app.output()}`);
        const text = await readFile(logFile, "utf8").catch(() => "");
        return text.slice(logStart).includes("app-loaded") ? text.slice(logStart) : "";
      },
      120_000,
      "the installed app URL",
    );
    const port = parseLoggedPort(log);
    assert.notEqual(port, 4310, "The app reused the live app's port 4310");
    assert.notEqual(port, 4311, "The app reused the dev app's port 4311");
    const health = await waitFor(
      async () => {
        const response = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(5_000) });
        return response.ok ? response.json() : undefined;
      },
      60_000,
      "the installed app health URL",
    );
    const page = await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(10_000) });
    await page.text();
    assert.equal(page.status, 200, "The installed app URL did not answer");
    assert.equal(health.status, "ok");
    if (firstRun) assert.equal(health.catalog, null, "The isolated first run unexpectedly has a catalog");
    return { port, logFile, health };
  };

  const closeWindow = async (logFile) => {
    // The first-run shell can still be reloading when the health URL already
    // answers; wait for a closable main window instead of failing on that gap.
    const close = await run("powershell.exe", [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      `$deadline = [DateTime]::UtcNow.AddSeconds(30)
while ([DateTime]::UtcNow -lt $deadline) {
  $process = Get-Process -Id ${app.child.pid} -ErrorAction SilentlyContinue
  if (-not $process) { exit 0 }
  if ($process.CloseMainWindow()) { exit 0 }
  Start-Sleep -Milliseconds 500
}
Write-Output "window handle=$($process.MainWindowHandle) title=$($process.MainWindowTitle) responding=$($process.Responding)"
exit 1`,
    ]);
    assert.equal(close.code, 0, `Could not close the installed app window: ${close.stdout}${close.stderr}`);
    const appExit = await Promise.race([
      app.exited,
      delay(45_000, undefined, { ref: false }).then(() => {
        throw new Error("The installed app did not close");
      }),
    ]);
    assert.equal(appExit.code, 0, `The installed app closed with ${appExit.code}`);
    app = undefined;
    assert.match(await readFile(logFile, "utf8"), /shutdown/u);
    assert.match(await readFile(logFile, "utf8"), /quit/u);
    return appExit;
  };

  const closeInstalled = async (logFile) => {
    const closingPort = parseLoggedPort(await readFile(logFile, "utf8"));
    const sockets = await run("powershell.exe", [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      `Get-NetTCPConnection -LocalPort ${closingPort} -ErrorAction SilentlyContinue | Select-Object State,RemoteAddress,RemotePort,OwningProcess | ConvertTo-Json -Compress`,
    ]);
    report.connections = sockets.stdout.trim();
    // A first run can still be building when its URL already answers; a close
    // then asks about maintenance, so wait for the live status to be idle.
    const read = (port, path) =>
      fetch(`http://127.0.0.1:${port}${path}`, { signal: AbortSignal.timeout(2_000) })
        .then((response) => (response.ok ? response.json() : undefined))
        .catch(() => undefined);
    await waitFor(
      async () => {
        const port = parseLoggedPort(await readFile(logFile, "utf8"));
        const [catalog, backup] = await Promise.all([
          read(port, "/api/catalog/status"),
          read(port, "/api/system/backup/status"),
        ]);
        return catalog?.refresh?.state !== "running" && backup?.backup?.state !== "running";
      },
      120_000,
      "the installed app to finish maintenance",
    );
    return closeWindow(logFile);
  };

  const writeHeaders = (port, health) => ({
    origin: `http://127.0.0.1:${port}`,
    "content-type": "application/json",
    "x-mtg-tool-write-token": health.writeToken,
  });

  const createDeck = async (port, health, title) => {
    const response = await fetch(`http://127.0.0.1:${port}/api/decks`, {
      method: "POST",
      headers: writeHeaders(port, health),
      body: JSON.stringify({ title }),
      signal: AbortSignal.timeout(15_000),
    });
    if (response.status !== 201)
      assert.fail(`Deck creation answered HTTP ${response.status}: ${await response.text()}`);
    return (await response.json()).document;
  };

  const listDecks = async (port) => {
    const response = await fetch(`http://127.0.0.1:${port}/api/decks`, { signal: AbortSignal.timeout(15_000) });
    assert.equal(response.status, 200, `Deck list answered HTTP ${response.status}`);
    return (await response.json()).decks;
  };

  const readRecordedVersion = async (root) => {
    const value = JSON.parse(await readFile(join(root, "app-version.json"), "utf8"));
    assert.equal(typeof value.appVersion, "string", "The version record has no appVersion");
    return value.appVersion;
  };

  /** Store and record bytes only: logs and the Electron profile are not user data. */
  const storeInventory = async (root) => {
    const records = [];
    for (const directory of ["catalog", "backups"]) {
      if (!(await pathExists(join(root, directory)))) continue;
      for (const record of await inventory(join(root, directory))) {
        records.push({ ...record, path: `${directory}/${record.path}` });
      }
    }
    if (await pathExists(join(root, "app-version.json"))) {
      const bytes = await readFile(join(root, "app-version.json"));
      records.push({
        path: "app-version.json",
        size: bytes.length,
        sha256: createHash("sha256").update(bytes).digest("hex"),
      });
    }
    return records.sort((left, right) => left.path.localeCompare(right.path));
  };

  // Refuse before creating anything: cleanup removes these, so they must be this run's own.
  for (const path of [install, secondInstall, installerTemp]) {
    assert.equal(await pathExists(path), false, `Refusing an existing folder: ${path}`);
  }
  await mkdir(scratch, { recursive: true });
  await mkdir(installerTemp, { recursive: true });
  await mkdir(appTemp, { recursive: true });
  await mkdir(profile, { recursive: true });
  await record();

  try {
    assert.equal(
      await pathExists(defaultInstall),
      false,
      `Refusing to overwrite an existing install: ${defaultInstall}`,
    );
    const realDataBefore = (await pathExists(realDataRoot)) ? await inventory(realDataRoot) : [];
    for (const link of [desktopLink, startMenuLink]) {
      if (!(await pathExists(link))) continue;
      await mkdir(shortcutBackup, { recursive: true });
      const backup = join(shortcutBackup, `${link.length}-${link.split(sep).at(-1)}`);
      await copyFile(link, backup);
      shortcuts.push({ link, backup });
    }
    step("preflight", {
      legacyShortcutsBackedUp: shortcuts.length,
      realDataRootPresent: realDataBefore.length > 0,
    });

    // 1. Silent per-user install into a temp folder.
    step("install", { exitCode: await installApp() });

    // 2. The #774 bundle is unpacked beside the app, complete and card-data free.
    const bundle = join(install, "resources", "bundle");
    const bundleReport = await verifyRuntimeBundle(bundle);
    assertNoCardData(await walk(bundle));
    assert(await pathExists(join(bundle, runtimeNodeFile())), `The installed bundle has no ${runtimeNodeFile()}`);
    assert.equal(
      await pathExists(join(install, "resources", "app.asar")),
      true,
      "The app was not packaged in app.asar",
    );
    step("bundle", { files: bundleReport.files, totalBytes: bundleReport.totalBytes });

    // 3. Pre-launch inventory refuses a same-size changed bundle file.
    const changedFile = join(bundle, "package.json");
    const original = await readFile(changedFile);
    const changed = Buffer.from(original);
    changed[0] ^= 1;
    await writeFile(changedFile, changed);
    let refused = false;
    try {
      await verifyRuntimeBundle(bundle);
    } catch (error) {
      refused = /hash mismatch/iu.test(error.message);
    } finally {
      await writeFile(changedFile, original);
    }
    assert(refused, "A changed installed bundle file was not refused by the pre-launch inventory");
    await verifyRuntimeBundle(bundle);
    step("bundle-change-refused");

    // 4. Both shortcuts exist after install.
    assert(await pathExists(desktopLink), `No desktop shortcut: ${desktopLink}`);
    assert(await pathExists(startMenuLink), `No Start menu shortcut: ${startMenuLink}`);
    step("shortcuts", { desktop: desktopLink, startMenu: startMenuLink });

    // 5. Launch from the install folder with no repo on PATH and an isolated root.
    const launch = await launchInstalled(appEnvironment, dataRoot);
    report.port = launch.port;
    step("launch", {
      port: launch.port,
      health: launch.health.status,
      catalog: launch.health.catalog,
      appUrl: `http://127.0.0.1:${launch.port}/`,
    });

    // 6. Installing over the running app refuses with a message.
    const refusal = join(installerTemp, `${appName}-install-refused.txt`);
    const overRun = await run(installer.path, ["/S", `/D=${secondInstall}`], {
      env: { ...process.env, TEMP: installerTemp, TMP: installerTemp },
      timeout: 120_000,
    });
    assert.equal(overRun.code, 2, `Installing over a running app exited ${overRun.code}, expected refusal code 2`);
    assert(await pathExists(refusal), "The silent refusal left no message");
    assert.match(await readFile(refusal, "utf8"), /is running/iu);
    assert.equal(
      await pathExists(join(secondInstall, appExecutable)),
      false,
      "The refused install wrote application files",
    );
    step("install-over-running-refused", { exitCode: overRun.code, message: refusal });

    // 7. A second launch focuses the first window and exits without a second port.
    const second = start(join(install, appExecutable), [], { cwd: install, env: appEnvironment });
    const secondExit = await Promise.race([
      second.exited,
      delay(30_000, undefined, { ref: false }).then(() => {
        second.child.kill();
        throw new Error("A second launch did not exit");
      }),
    ]);
    assert.equal(secondExit.code, 0, `A second launch exited ${secondExit.code}`);
    const afterSecond = await readFile(launch.logFile, "utf8");
    assert.match(afterSecond, /second-instance/u, "The second launch was not handed to the first window");
    assert.equal(parseLoggedPort(afterSecond), launch.port, "A second launch started a second app port");
    const secondHealth = await fetch(`http://127.0.0.1:${launch.port}/api/health`);
    await secondHealth.text();
    assert.equal(secondHealth.ok, true, "The first window stopped");
    step("second-launch-exit", { exitCode: secondExit.code });

    // 8. Close the window and wait for the shell to drain its sidecar.
    const appExit = await closeInstalled(launch.logFile);
    step("close", { exitCode: appExit.code });

    // 9. A deck created by v1 is still there after v2 is installed over it, and
    // the version record moves forward. The explicit database path starts the
    // already-created legacy store outside first-run, where deck writes are allowed.
    const catalogPath = join(dataRoot, "catalog", "catalog.sqlite");
    assert(await pathExists(catalogPath), "The first run created no catalog to upgrade");
    const upgradeEnvironment = { ...appEnvironment, MTG_TOOL_DATABASE_PATH: catalogPath };
    const v1 = await launchInstalled(upgradeEnvironment, dataRoot, { firstRun: false });
    const deck = await createDeck(v1.port, v1.health, "Installer upgrade deck");
    assert.equal(await readRecordedVersion(dataRoot), installer.version, "The v1 launch recorded another version");
    await closeInstalled(v1.logFile);
    step("upgrade-v1-data", { port: v1.port, deckId: deck.deckId, version: installer.version });

    // 10. A higher-version installer over v1 upgrades in place and keeps data.
    const upgrade = await buildUpgradeInstaller(installer.version);
    const upgradeInfo = await describeInstaller(upgrade.path);
    report.upgradeInstaller = { ...upgradeInfo, version: upgrade.version };
    step("upgrade-installer-built", { version: upgrade.version, sha256: upgradeInfo.sha256 });
    await installApp(upgrade.path, "Silent upgrade install");
    const v2 = await launchInstalled(upgradeEnvironment, dataRoot, { firstRun: false });
    assert.equal(await readRecordedVersion(dataRoot), upgrade.version, "The v2 launch did not record its version");
    const decks = await listDecks(v2.port);
    assert(
      decks.some((candidate) => candidate.deckId === deck.deckId && candidate.title === "Installer upgrade deck"),
      "The upgrade lost the v1 deck",
    );
    await closeInstalled(v2.logFile);
    step("upgrade-keeps-data", {
      from: installer.version,
      to: upgrade.version,
      deckId: deck.deckId,
      record: upgrade.version,
    });

    // 11. The older installer over newer data is refused before any store opens.
    const storeBeforeDowngrade = await storeInventory(dataRoot);
    await installApp(installer.path, "Silent downgrade install");
    const downgradeLog = join(dataRoot, "logs", "desktop.log");
    const logBeforeRefusal = await readFile(downgradeLog, "utf8").catch(() => "");
    app = start(join(install, appExecutable), [], { cwd: install, env: upgradeEnvironment });
    await waitFor(
      async () => {
        const text = await readFile(downgradeLog, "utf8").catch(() => "");
        return text.slice(logBeforeRefusal.length).includes("version-record-refused") ? text : "";
      },
      120_000,
      "the older version refusal",
    );
    await closeWindow(downgradeLog);
    const refusedLog = (await readFile(downgradeLog, "utf8")).slice(logBeforeRefusal.length);
    assert.match(refusedLog, /version-record-refused record=\d+\.\d+\.\d+/u);
    assert.equal(/sidecar-spawn/u.test(refusedLog), false, "The refused older version started its engine");
    assert.equal(/app-loaded/u.test(refusedLog), false, "The refused older version loaded the app page");
    assert.deepEqual(
      await storeInventory(dataRoot),
      storeBeforeDowngrade,
      "The refused older version changed the store or version record",
    );
    step("older-version-refused", { version: installer.version, record: upgrade.version });

    // 12. Silent uninstall removes program files and shortcuts but not the data root.
    const dataBefore = await inventory(dataRoot);
    assert(dataBefore.length > 0, "The isolated data root has no files to preserve");
    const uninstall = await run(join(install, uninstallExecutable), ["/S"], {
      env: { ...process.env, TEMP: installerTemp, TMP: installerTemp },
      timeout: 180_000,
    });
    assert.equal(uninstall.code, 0, `Silent uninstall failed (${uninstall.code}): ${uninstall.stderr}`);
    uninstalled = true;
    await waitFor(
      async () =>
        !(await pathExists(install)) && !(await pathExists(desktopLink)) && !(await pathExists(startMenuLink)),
      60_000,
      "program files and shortcuts removal",
    );
    assert.equal(await pathExists(install), false, `Program files remain: ${install}`);
    assert.equal(await pathExists(desktopLink), false, "The desktop shortcut remains after uninstall");
    assert.equal(await pathExists(startMenuLink), false, "The Start menu shortcut remains after uninstall");
    assert.deepEqual(await inventory(dataRoot), dataBefore, "Uninstall changed the isolated data root");
    const realDataAfter = (await pathExists(realDataRoot)) ? await inventory(realDataRoot) : [];
    assert.deepEqual(realDataAfter, realDataBefore, "The check touched the real application data root");
    assert.equal(await pathExists(defaultInstall), false, "The check wrote to the default install folder");
    step("uninstall", { exitCode: uninstall.code, dataRootFiles: dataBefore.length });

    // 10. Pair A: a silent uninstall with defaults keeps the product data root.
    // The shell's default root is <LOCALAPPDATA>\The Infinite Archive, so the
    // launch and the uninstaller both see the isolated profile.
    const productDataRoot = join(profile, appName);
    const outsideBackup = join(profile, `${appName} backups`);
    const marker = join(productDataRoot, "installer-check-marker.txt");
    await installApp(installer.path, "Silent install for the keep-data check");
    const keepLaunch = await launchInstalled(baseEnvironment, productDataRoot);
    await closeInstalled(keepLaunch.logFile);
    assert(await pathExists(productDataRoot), `The default launch created no data root: ${productDataRoot}`);
    await writeFile(marker, "installer-check marker\n");
    const keptBefore = await inventory(productDataRoot);
    const keepRun = await run(join(install, uninstallExecutable), ["/S"], {
      env: { ...process.env, LOCALAPPDATA: profile, TEMP: installerTemp, TMP: installerTemp },
      timeout: 180_000,
    });
    assert.equal(keepRun.code, 0, `Silent keep-data uninstall failed (${keepRun.code}): ${keepRun.stderr}`);
    uninstalled = true;
    await waitFor(
      async () => !(await pathExists(install)),
      60_000,
      "program files removal after the keep-data uninstall",
    );
    assert.equal(await pathExists(install), false, `Program files remain: ${install}`);
    assert(await pathExists(productDataRoot), "The default uninstall removed the product data root");
    assert.deepEqual(
      await inventory(productDataRoot),
      keptBefore,
      "The default uninstall changed the product data root",
    );
    assert(await pathExists(marker), "The default uninstall removed the marker file");
    step("uninstall-keeps-data", { exitCode: keepRun.code, files: keptBefore.length, marker });

    // 11. Pair A: a reinstall leaves the kept data and marker in place.
    const reinstallCode = await installApp(installer.path, "Silent reinstall over kept data");
    assert(await pathExists(marker), "The reinstall removed the kept marker");
    step("reinstall-keeps-data", { exitCode: reinstallCode, marker });

    // 12. Pair B: /REMOVEDATA removes only the product data root.
    await mkdir(outsideBackup, { recursive: true });
    const outsideMarker = join(outsideBackup, "backup.marker");
    await writeFile(outsideMarker, "outside the data root\n");
    const outsideBefore = await inventory(outsideBackup);
    const removeRun = await run(join(install, uninstallExecutable), ["/S", "/REMOVEDATA"], {
      env: { ...process.env, LOCALAPPDATA: profile, TEMP: installerTemp, TMP: installerTemp },
      timeout: 180_000,
    });
    assert.equal(removeRun.code, 0, `Silent remove-data uninstall failed (${removeRun.code}): ${removeRun.stderr}`);
    uninstalled = true;
    await waitFor(
      async () => !(await pathExists(install)) && !(await pathExists(productDataRoot)),
      60_000,
      "program files and product data root removal",
    );
    assert.equal(
      await pathExists(productDataRoot),
      false,
      `The remove-data uninstall kept the data root: ${productDataRoot}`,
    );
    assert.deepEqual(
      await inventory(outsideBackup),
      outsideBefore,
      "The remove-data uninstall touched a sibling backup folder",
    );
    assert.deepEqual(
      (await pathExists(realDataRoot)) ? await inventory(realDataRoot) : [],
      realDataBefore,
      "The remove-data uninstall touched the real application data root",
    );
    step("uninstall-removes-data", {
      exitCode: removeRun.code,
      removed: productDataRoot,
      sibling: outsideBackup,
    });

    report.status = "passed";
  } catch (error) {
    report.status = "failed";
    report.error = error instanceof Error ? error.message : String(error);
    report.steps.push({ name: "failure", ok: false, error: report.error });
    // Only the report survives cleanup; keep the tail that explains the failure.
    report.log = await readFile(join(dataRoot, "logs", "desktop.log"), "utf8")
      .then((text) => text.slice(-12_000))
      .catch(() => "");
    throw error;
  } finally {
    if (app && app.child.exitCode === null) {
      await run("powershell.exe", [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        `$process = Get-Process -Id ${app.child.pid} -ErrorAction SilentlyContinue; if ($process) { $process.CloseMainWindow() | Out-Null }`,
      ]).catch(() => undefined);
      await Promise.race([app.exited, delay(15_000, undefined, { ref: false })]).catch(() => undefined);
      if (app.child.exitCode === null) app.child.kill();
    }
    if (installed) {
      if (!uninstalled && (await pathExists(join(install, uninstallExecutable)))) {
        await run(join(install, uninstallExecutable), ["/S"], {
          env: { ...process.env, TEMP: installerTemp, TMP: installerTemp },
          timeout: 180_000,
        }).catch(() => undefined);
      }
      // The silent uninstaller detaches and removes shortcuts after the program
      // files; restoring the legacy shortcut earlier lets its deletion win.
      await waitFor(
        async () =>
          !(await pathExists(install)) && !(await pathExists(desktopLink)) && !(await pathExists(startMenuLink)),
        90_000,
        "cleanup uninstall",
      ).catch(() => undefined);
    }
    for (const { link, backup } of shortcuts) {
      if (await pathExists(backup)) await copyFile(backup, link);
    }
    // 10. Remove every scratch path this check created; only the report remains.
    const shortPaths = [install, secondInstall, installerTemp];
    const remove = async (path) => {
      assertRemovablePath(scratch, shortPaths, path);
      await rm(path, { recursive: true, force: true });
    };
    await remove(installerTemp);
    await remove(secondInstall);
    await remove(install);
    for (const path of [dataRoot, profile, appTemp, shortcutBackup]) await remove(path);
    await record();
  }
  return report;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const report = await installerCheck();
    console.log(
      `installer check passed: ${report.installer.size} bytes, install ${report.install}, port ${report.port}, data ${report.dataRoot}`,
    );
  } catch (error) {
    console.error(`installer check failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
