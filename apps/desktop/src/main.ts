import { app, BrowserWindow, dialog, ipcMain, Menu, screen, session, shell } from "electron";
import { randomUUID } from "node:crypto";
import { accessSync, appendFileSync, constants, mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  closeChoice,
  describeMaintenance,
  forcedStopConfirmed,
  keepWorkingAction,
  trayTooltip,
  type MaintenanceJob,
} from "./close-choice.js";
import { askRendererToClose, createCloseFlow, isQuitRequest } from "./close-guard.js";
import { applicationDataFolder, bundleRoot, resolveDataRoot, selectionFile } from "./config.js";
import { removeOriginFile, writeOriginFile } from "./origin-file.js";
import { saveDialogOptions } from "./downloads.js";
import { planEngineLaunch, restartOntoSelection } from "./engine.js";
import { isExternalBrowserUrl } from "./external-links.js";
import { isAppSender } from "./folder-picker.js";
import { rotateLargeLog } from "./log-rotation.js";
import { menuTemplate } from "./menu.js";
import { isAllowedNavigation } from "./navigation.js";
import { errorPageUrl } from "./pages.js";
import { allowPermission } from "./permissions.js";
import { freeLoopbackPort } from "./ports.js";
import { isPrepareRequest, prepareStore } from "./prepare.js";
import { userNamespacesBlocked } from "./sandbox.js";
import { readSelection, readSelectionIfPresent, type ApplicationSelection } from "./selection.js";
import { startSidecar, type Sidecar } from "./sidecar.js";
import { createTray, type ShellTray } from "./tray.js";
import { decideVersionRecord, readVersionRecord, writeVersionRecord } from "./version-record.js";
import { applyWindowAction } from "./window-controls.js";
import { createWindowDrag } from "./window-drag.js";

const startedAt = performance.now();
const owner = randomUUID();
const environment = process.env;
const staticRoot = join(__dirname, "..", "static");
const startingPage = join(staticRoot, "starting.html");

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

let dataRoot: string;
let configurationError: string | undefined;
try {
  dataRoot = resolveDataRoot(environment);
} catch (error) {
  // Keep a writable profile and log so the failure can still be explained.
  dataRoot = join(app.getPath("userData"), applicationDataFolder);
  configurationError = message(error);
}
// Chromium's single-instance lock does not create this folder on first launch.
let profileFolder = join(dataRoot, "shell");
try {
  mkdirSync(profileFolder, { recursive: true });
  accessSync(profileFolder, constants.W_OK);
} catch (error) {
  // Without a writable profile the lock fails and the app would quit without a word.
  profileFolder = join(app.getPath("temp"), `${applicationDataFolder} shell`);
  mkdirSync(profileFolder, { recursive: true });
  configurationError ??= `The app cannot write to its data folder ${dataRoot}. Allow writing there, then start the app again. (${message(error)})`;
}
app.setPath("userData", profileFolder);
let logFile = join(dataRoot, "logs", "desktop.log");
try {
  mkdirSync(join(dataRoot, "logs"), { recursive: true });
} catch {
  logFile = join(app.getPath("userData"), "desktop.log");
}
try {
  rotateLargeLog(logFile, 5 * 1024 * 1024);
} catch {
  // A failed rotation keeps appending to the same log.
}
function log(line: string): void {
  try {
    appendFileSync(logFile, `${new Date().toISOString()} ${line}\n`);
  } catch {
    // The window, not the log, must still explain the failure.
  }
}

let mainWindow: BrowserWindow | undefined;
let sidecar: Sidecar | undefined;
let appOrigin: string | undefined;
let engineFailed = false;
let allowQuit = false;
let closing: Promise<void> | undefined;
let tray: ShellTray | undefined;
let trayPoll: NodeJS.Timeout | undefined;

async function statusJson(url: string): Promise<unknown> {
  const response = await fetch(url, {
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(2_000),
  });
  if (!response.ok) throw new Error(`${url} answered HTTP ${response.status}`);
  return response.json();
}

/** The two existing read-only status answers; an unreachable engine reads as idle. */
async function runningMaintenance(): Promise<MaintenanceJob | null> {
  if (!appOrigin) return null;
  const [catalog, backup] = await Promise.allSettled([
    statusJson(`${appOrigin}/api/catalog/status`),
    statusJson(`${appOrigin}/api/system/backup/status`),
  ]);
  return describeMaintenance(
    catalog.status === "fulfilled" ? catalog.value : undefined,
    backup.status === "fulfilled" ? backup.value : undefined,
  );
}

function stopTrayPolling(): void {
  if (trayPoll) clearTimeout(trayPoll);
  trayPoll = undefined;
}

function startTrayPolling(): void {
  if (trayPoll) return;
  const poll = async () => {
    trayPoll = undefined;
    if (!tray) return;
    tray.setTooltip(trayTooltip(await runningMaintenance().catch(() => null)));
    trayPoll = setTimeout(() => void poll(), 2_000);
    trayPoll.unref();
  };
  trayPoll = setTimeout(() => void poll(), 2_000);
  trayPoll.unref();
}

function restoreFromTray(): void {
  stopTrayPolling();
  tray?.destroy();
  tray = undefined;
  const window = mainWindow;
  if (!window || window.isDestroyed()) return;
  window.show();
  window.focus();
  log("tray-restored");
}

function keepWorkingInTray(job: MaintenanceJob): void {
  const window = mainWindow;
  if (!window || window.isDestroyed()) {
    void shutdown();
    return;
  }
  if (keepWorkingAction() === "minimize") {
    window.minimize();
    log(`minimized ${job.kind}`);
    return;
  }
  window.hide();
  if (!tray) tray = createTray(restoreFromTray);
  tray.setTooltip(trayTooltip(job));
  startTrayPolling();
  log(`tray-hidden ${job.kind}`);
}

async function forgetOrigin(): Promise<void> {
  if (appOrigin)
    await removeOriginFile(dataRoot, appOrigin).catch((error) => log(`origin-file-failed ${message(error)}`));
}

async function closeCompletely(): Promise<void> {
  stopTrayPolling();
  tray?.destroy();
  tray = undefined;
  log("forced-stop");
  try {
    if (sidecar) {
      const result = await sidecar.stop(10_000);
      log(`forced-stop-exit code=${result.exit?.code ?? "none"} timedOut=${result.timedOut}`);
    }
  } catch (error) {
    log(`forced-stop-failed ${message(error)}`);
  }
  await forgetOrigin();
  allowQuit = true;
  log("forced-quit");
  app.exit(1);
}

/** The unsaved-deck close question; true only when the person chose to close without the changes. */
async function confirmUnsaved(window: BrowserWindow): Promise<boolean> {
  const result = await dialog.showMessageBox(window, {
    type: "warning",
    title: "Deck changes are not saved",
    message: "Your last deck changes could not be saved.",
    detail: "Keep the window open to try again, or close without them.",
    buttons: ["Keep open", "Close without saving"],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
  });
  const close = result.response === 1;
  log(close ? "close-choice unsaved-close" : "close-choice unsaved-keep-open");
  return close;
}

/** The maintenance dialogs. True only when the person confirmed Close completely. */
async function askAboutMaintenance(window: BrowserWindow, job: MaintenanceJob): Promise<boolean> {
  const minimizing = keepWorkingAction() === "minimize";
  const first = await dialog.showMessageBox(window, {
    type: "warning",
    title: "Maintenance is still running",
    message: job.kind === "backup" ? "A backup is still running." : "A catalog update is still running.",
    detail: `${trayTooltip(job)}\n\n${
      minimizing
        ? "Keep working in the background, close completely, or cancel."
        : "Keep working in the tray, close completely, or cancel."
    }`,
    buttons: [minimizing ? "Keep working in the background" : "Keep working in tray", "Close completely", "Cancel"],
    defaultId: 0,
    cancelId: 2,
    noLink: true,
  });
  const choice = closeChoice(first.response);
  log(`close-choice ${choice}`);
  if (choice === "keep-working") {
    keepWorkingInTray(job);
    return false;
  }
  if (choice === "cancel") return false;
  const confirmation = await dialog.showMessageBox(window, {
    type: "warning",
    title: "Close completely?",
    message: "Stop the running maintenance now?",
    detail:
      "The unfinished backup or update will not be kept. Your last verified backup and saved data stay, and the next launch recovers. Interrupted output stays unverified.",
    buttons: ["Close completely", "Cancel"],
    defaultId: 1,
    cancelId: 1,
    noLink: true,
  });
  if (!forcedStopConfirmed(confirmation.response)) {
    log("close-choice cancelled-at-confirmation");
    return false;
  }
  return true;
}

// Close and Quit ask the page whether it is safe to leave before the engine drains (#1682).
const closeFlow = createCloseFlow<BrowserWindow>({
  maintenance: () =>
    runningMaintenance().catch((error) => {
      log(`maintenance-status-failed ${message(error)}`);
      return null;
    }),
  handleMaintenance: (window, job) => {
    if (!window.isDestroyed() && !window.isVisible()) restoreFromTray();
    return askAboutMaintenance(window, job);
  },
  askRenderer: (window) => {
    if (window.isDestroyed()) return Promise.resolve("leave");
    if (!window.isVisible()) restoreFromTray();
    return askRendererToClose(window.webContents, ipcMain, undefined, log);
  },
  confirmUnsaved,
  shutdown: () => shutdown(),
  closeCompletely,
  closing: () => closing,
  log,
});
const requestClose = closeFlow.requestClose;

function createWindow(): { window: BrowserWindow; firstPaint: Promise<void> } {
  const window = new BrowserWindow({
    width: 1280,
    height: 844,
    show: false,
    frame: false,
    autoHideMenuBar: false,
    backgroundColor: "#16181d",
    webPreferences: {
      preload: join(__dirname, "preload.js"),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true,
    },
  });
  window.setMenuBarVisibility(false);
  window.webContents.setWindowOpenHandler(({ url }) => {
    if (isExternalBrowserUrl(url)) {
      void shell.openExternal(url).catch((error) => log(`popup-external-failed ${message(error)}`));
      log(`popup-external ${new URL(url).origin}`);
    } else {
      log(`popup-denied ${url}`);
    }
    return { action: "deny" };
  });
  window.webContents.on("will-frame-navigate", (event) => {
    if (isAllowedNavigation(event.url, { appOrigin, staticRoot })) return;
    event.preventDefault();
    log(`navigation-denied ${event.url}`);
  });
  window.webContents.on("will-redirect", (event, url) => {
    if (isAllowedNavigation(url, { appOrigin, staticRoot })) return;
    event.preventDefault();
    log(`navigation-denied ${url}`);
  });
  let painted = false;
  let showFallback: NodeJS.Timeout | undefined;
  const firstPaint = new Promise<void>((resolve) => {
    const paint = (reason: string) => {
      if (painted) return;
      painted = true;
      if (showFallback) clearTimeout(showFallback);
      log(`${reason} ${Math.round(performance.now() - startedAt)}ms`);
      window.show();
      resolve();
    };
    window.once("ready-to-show", () => paint("first-paint"));
    showFallback = setTimeout(() => paint("first-paint-fallback"), 2_000);
    showFallback.unref();
  });
  const sendMaximised = () => {
    if (window.webContents.isDestroyed()) return;
    window.webContents.send("archive:window:maximised", window.isMaximized());
  };
  window.on("maximize", sendMaximised);
  window.on("unmaximize", sendMaximised);
  window.on("close", (event) => {
    if (allowQuit) return;
    event.preventDefault();
    void requestClose(window);
  });
  window.on("closed", () => {
    if (mainWindow === window) mainWindow = undefined;
  });
  return { window, firstPaint };
}

async function showError(window: BrowserWindow, detail: string): Promise<void> {
  engineFailed = true;
  log(`error ${detail}`);
  log(`error-page ${logFile}`);
  if (window.isDestroyed()) return;
  try {
    await window.loadURL(errorPageUrl(detail, logFile));
    window.show();
  } catch (error) {
    log(`error-page-failed ${message(error)}`);
  }
}

async function startEngine(
  window: BrowserWindow | undefined,
  selection: ApplicationSelection | undefined,
  upgrade: boolean,
): Promise<{ engine: Sidecar; origin: string; savedDataNotice: string | null }> {
  const bundle = bundleRoot(environment);
  const port = await freeLoopbackPort();
  const origin = `http://127.0.0.1:${port}`;
  appOrigin = origin;
  log(`port ${port}`);
  log(`selection ${selection ? selection.checkpoint.path : "first-run"}`);
  const launch = planEngineLaunch({ selection, bundle, dataRoot, environment, port, upgrade });
  const engine = startSidecar({
    executable: join(bundle, "runtime", process.platform === "win32" ? "node.exe" : "node"),
    entry: launch.entry,
    arguments: launch.arguments,
    environment: launch.environment,
    owner,
    onOutput: (text) => log(`sidecar ${text.trimEnd()}`),
    onSlow: () => {
      log("sidecar-slow-start");
      if (!window || window.isDestroyed()) return;
      void window.webContents
        .executeJavaScript(
          `document.querySelector("p").textContent = "Preparing the card database. The first start after an install takes a minute or two."`,
        )
        .catch(() => undefined);
    },
  });
  sidecar = engine;
  log(`sidecar-spawn pid=${engine.pid ?? "unknown"}`);
  const ready = await engine.ready;
  if (ready.port !== port) throw new Error(`The card engine reported port ${ready.port}, expected ${port}`);
  log(`sidecar-ready pid=${engine.pid ?? "unknown"} port=${ready.port}`);
  void engine.exited.then((exit) => {
    if (sidecar !== engine || engineFailed || closing) return;
    log(`sidecar-exit code=${exit.code ?? "none"} signal=${exit.signal ?? "none"}`);
    if (!window) return;
    void showError(window, `The card engine stopped before the window was closed (exit ${exit.code ?? "unknown"}).`);
  });
  const health = await fetch(`${origin}/api/health`);
  // Consume the body so this keep-alive socket is idle before a later drain.
  await health.text();
  log(`health ${health.status}`);
  if (!health.ok) throw new Error(`The app answered /api/health with HTTP ${health.status}`);
  // Agents and pnpm smoke:live find the installed app's port here (#878).
  await writeOriginFile(dataRoot, origin, process.pid).catch((error) => log(`origin-file-failed ${message(error)}`));
  return { engine, origin, savedDataNotice: health.headers.get("x-mtg-tool-saved-data-notice") };
}

async function loadEngine(window: BrowserWindow, url: string): Promise<void> {
  await window.loadURL(url);
  log("app-loaded");
  // Electron 44 keeps this runtime accessor although its published types omit it.
  const preferences = (
    window.webContents as unknown as {
      getLastWebPreferences?: () => {
        sandbox?: boolean;
        nodeIntegration?: boolean;
        contextIsolation?: boolean;
        webSecurity?: boolean;
      } | null;
    }
  ).getLastWebPreferences?.();
  const requireType = await window.webContents.executeJavaScript("typeof window.require");
  log(
    `renderer ${JSON.stringify({
      sandbox: preferences?.sandbox,
      nodeIntegration: preferences?.nodeIntegration,
      contextIsolation: preferences?.contextIsolation,
      webSecurity: preferences?.webSecurity,
      nodeType: requireType,
    })}`,
  );
}

/**
 * First run publishes a selection and asks for a restart. Drain that server,
 * read the new selection, start the selected store on a fresh port and reload.
 * Any failure keeps the existing error page rather than a half-switched window.
 */
async function restartAfterFirstRun(window: BrowserWindow, firstRun: Sidecar): Promise<void> {
  try {
    await restartOntoSelection({
      drain: async () => {
        if (sidecar === firstRun) sidecar = undefined;
        return firstRun.close(10_000);
      },
      readSelection: () => readSelection(selectionFile(dataRoot, environment)),
      startSelected: async (selection) => {
        const started = await startEngine(window, selection, false);
        return { origin: started.origin };
      },
      reload: (url) => loadEngine(window, url),
    });
    log("first-run-restart");
  } catch (error) {
    if (closing) return;
    log(`first-run-restart-failed ${message(error)}`);
    await showError(window, message(error));
  }
}

async function boot(): Promise<void> {
  ipcMain.on("archive:window", (event, action) => {
    applyWindowAction(mainWindow, event.sender, action);
  });
  const dragWindow = createWindowDrag(screen);
  ipcMain.on("archive:window-drag", (event, phase) => dragWindow(mainWindow, event.sender, phase));
  ipcMain.handle("archive:pick-folder", async (event) => {
    if (!isAppSender(event.senderFrame?.url, appOrigin)) {
      log("folder-pick-denied");
      return undefined;
    }
    const window = BrowserWindow.fromWebContents(event.sender);
    if (!window) return undefined;
    const picked = await dialog.showOpenDialog(window, { properties: ["openDirectory"] });
    return picked.canceled ? undefined : picked.filePaths[0];
  });
  session.defaultSession.setPermissionRequestHandler((_contents, permission, callback, details) => {
    const allowed = allowPermission(permission, details.requestingUrl, appOrigin);
    if (!allowed) log(`permission-denied ${permission} ${URL.parse(details.requestingUrl)?.origin ?? "unknown"}`);
    callback(allowed);
  });
  session.defaultSession.setPermissionCheckHandler((_contents, permission, requestingOrigin) => {
    const allowed = allowPermission(permission, requestingOrigin, appOrigin);
    if (!allowed) log(`permission-denied ${permission} ${requestingOrigin}`);
    return allowed;
  });
  log("permissions-clipboard-only");
  session.defaultSession.on("will-download", (_event, item) => {
    item.setSaveDialogOptions(saveDialogOptions(item.getFilename()));
    item.once("done", (_event, state) => log(`download-${state}`));
  });
  // The hidden menu keeps its keyboard accelerators; the window hides the bar.
  Menu.setApplicationMenu(Menu.buildFromTemplate(menuTemplate()));
  const { window, firstPaint } = createWindow();
  mainWindow = window;
  void window.loadFile(startingPage).catch((error) => log(`starting-page-failed ${message(error)}`));
  // The window is usable before the engine exists; only then pay the spawn cost.
  await firstPaint;
  try {
    if (configurationError) throw new Error(configurationError);
    const record = await readVersionRecord(dataRoot);
    const decision = decideVersionRecord(record, app.getVersion());
    if (decision.action === "refuse") {
      const found = record.state === "recorded" ? record.appVersion : record.state;
      log(`version-record-refused record=${found} running=${app.getVersion()}`);
      await showError(window, decision.message);
      return;
    }
    const selection = await readSelectionIfPresent(selectionFile(dataRoot, environment));
    const started = await startEngine(window, selection, decision.upgrade);
    await writeVersionRecord(dataRoot, app.getVersion()).catch((error) =>
      log(`version-record-failed ${message(error)}`),
    );
    if (!selection) {
      void started.engine.firstRunComplete.then(() => void restartAfterFirstRun(window, started.engine));
    }
    await loadEngine(window, `${started.origin}/`);
    if (started.savedDataNotice)
      void dialog.showMessageBox(window, {
        type: "info",
        title: "Saved data not updated",
        message: started.savedDataNotice,
        buttons: ["OK"],
        noLink: true,
      });
  } catch (error) {
    log(`engine-failed ${message(error)}`);
    await showError(window, message(error));
  }
}

async function prepare(): Promise<void> {
  log("prepare-start");
  let exitCode = 0;
  let origin: string | undefined;
  try {
    if (configurationError) throw new Error(configurationError);
    const record = await readVersionRecord(dataRoot);
    const decision = decideVersionRecord(record, app.getVersion());
    if (decision.action === "refuse") {
      const found = record.state === "recorded" ? record.appVersion : record.state;
      log(`version-record-refused record=${found} running=${app.getVersion()}`);
      throw new Error(decision.message);
    }
    await prepareStore({
      hasSelection: async () => (await readSelectionIfPresent(selectionFile(dataRoot, environment))) !== undefined,
      start: async () => {
        const started = await startEngine(undefined, undefined, decision.upgrade);
        origin = started.origin;
        return started.engine;
      },
      isPreparing: async () => {
        if (!origin) return true;
        const response = await fetch(`${origin}/api/catalog/status`, {
          cache: "no-store",
          headers: { accept: "application/json" },
          signal: AbortSignal.timeout(5_000),
        });
        const text = await response.text();
        if (!response.ok) throw new Error(`The catalog status answered HTTP ${response.status}`);
        const status = JSON.parse(text) as { refresh?: { state?: unknown } } | null;
        return status?.refresh?.state === "running" || status?.refresh?.state === "succeeded";
      },
      recordVersion: () => writeVersionRecord(dataRoot, app.getVersion()),
    });
    log("prepare-done");
  } catch (error) {
    exitCode = 1;
    log(`prepare-failed ${message(error)}`);
    if (sidecar) await sidecar.stop(10_000).catch((error) => log(`prepare-stop-failed ${message(error)}`));
  }
  sidecar = undefined;
  await forgetOrigin();
  app.exit(exitCode);
}

function shutdown(): Promise<void> {
  if (closing) return closing;
  closing = Promise.resolve()
    .then(async () => {
      // Stop the renderer first: its open page connections would otherwise keep
      // the sidecar's HTTP server from draining inside the close timeout.
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.destroy();
      log("shutdown");
      let exitCode = 0;
      if (sidecar) {
        const result = await sidecar.close(10_000);
        log(`sidecar-close ${result.timedOut ? "timeout" : `code=${result.exit?.code ?? "none"}`}`);
        if (result.timedOut || (!engineFailed && result.exit?.code !== 0)) exitCode = 1;
      }
      await forgetOrigin();
      allowQuit = true;
      log("quit");
      app.exit(exitCode);
    })
    .catch((error) => {
      log(`shutdown-failed ${message(error)}`);
      allowQuit = true;
      app.exit(1);
    });
  return closing;
}

// Must be set before Electron is ready; see sandbox.ts for why this is only a fallback.
if (process.platform === "linux" && userNamespacesBlocked()) {
  app.commandLine.appendSwitch("no-sandbox");
  log("sandbox-skipped user namespaces are blocked");
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", (_event, argv) => {
    if (isQuitRequest(argv)) {
      log("second-instance quit");
      app.quit();
      return;
    }
    log("second-instance");
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    app.focus({ steal: true });
    mainWindow.focus();
    log(`second-instance focused=${mainWindow.isFocused()}`);
  });
  app.on("window-all-closed", () => {
    void shutdown();
  });
  app.on("before-quit", (event) => {
    if (allowQuit) return;
    event.preventDefault();
    void closeFlow.requestQuit(mainWindow);
  });
  void app
    .whenReady()
    .then(isPrepareRequest(process.argv) ? prepare : boot)
    .catch((error) => {
      log(`boot-failed ${message(error)}`);
      app.exit(1);
    });
}
