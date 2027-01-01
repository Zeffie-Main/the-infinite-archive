// Authored DESKTOP-01 candidate. No normal-app selection or private store discovery.
const { app, BrowserWindow, session } = require("electron");
const { spawn } = require("node:child_process");
const { readFileSync, mkdirSync, writeFileSync } = require("node:fs");
const { join, resolve } = require("node:path");
const { randomUUID, createHash } = require("node:crypto");
const assert = require("node:assert/strict");
const index = process.argv.findIndex(value => resolve(value) === resolve(__filename));
assert(index >= 0);
const [bundle, inputFile, state, ...extra] = process.argv.slice(index + 1);
assert(bundle && inputFile && state && extra.length === 0);
const input = JSON.parse(readFileSync(inputFile, "utf8"));
assert.equal(input.format, "archive-authored-runtime-input-v1");
if (input.reviewDeckId !== undefined) assert.match(input.reviewDeckId, /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u);
mkdirSync(state, { recursive: true });
app.setPath("userData", join(state, "shell-profile"));
const owner = randomUUID(), port = 4326, base = `http://127.0.0.1:${port}`;
const started = performance.now();
let child, window, terminal, readySignal, closing, allowQuit = false, exitCode = 0, log = "";
const receipt = { format: "archive-electron-shell-proof-v2", owner: process.env.MTG_SHELL_PROOF_OWNER ?? randomUUID(), bootstrapSha256: createHash("sha256").update(readFileSync(__filename)).digest("hex"), status: "starting", stage: "preflight", pid: process.pid, electron: process.versions.electron, normalStore: false };
const persist = () => writeFileSync(join(state, "shell-status.json"), JSON.stringify(receipt, null, 2) + "\n");
const timeout = (ms, value) => new Promise(done => setTimeout(() => done(value), ms).unref());
persist();
function failure(stage, error) {
  exitCode = 1;
  receipt.status = "failed";
  receipt.failure ??= { stage, code: error.code, message: error.message };
  persist();
  void close();
}
function close() {
  if (closing) return closing;
  clearInterval(control);
  closing = Promise.resolve().then(async () => {
    const start = performance.now();
    receipt.stage = "draining";
    if (child && terminal) {
      // The production entry installs ownership before asynchronous admission.
      // An early close waits for a safe validation boundary without publishing UI.
      if (child.connected && child.exitCode === null && child.signalCode === null) {
        child.send({ format: "archive-owned-runtime-control-v1", owner, action: "close" }, error => {
          if (error) { exitCode = 1; receipt.status = "failed"; receipt.failure ??= { stage: "close-ipc", message: "Owned runtime close channel failed" }; child.kill(); }
        });
      }
      let result = await Promise.race([terminal, timeout(10000, "timeout")]);
      if (result === "timeout") {
        child.kill();
        result = await Promise.race([terminal, timeout(5000, "timeout")]);
        exitCode = 1;
        receipt.status = "failed";
        receipt.failure ??= { stage: "drain", message: "Owned sidecar did not close within deadline" };
      }
      receipt.sidecarTerminal = result;
      receipt.sidecarReaped = typeof result === "object";
      if (typeof result === "object" && (result.code !== 0 || result.error)) {
        exitCode = 1;
        receipt.status = "failed";
        receipt.failure ??= { stage: "sidecar-exit", message: "Owned sidecar exit was not successful", ...result };
      }
    }
    receipt.closeMs = performance.now() - start;
    receipt.logSha256 = createHash("sha256").update(log).digest("hex");
    writeFileSync(join(state, "sidecar.log"), log);
    if (receipt.status !== "failed") receipt.status = "closed";
    receipt.stage = "quitting";
    persist();
    allowQuit = true;
    process.exitCode = exitCode;
    app.quit();
  });
  return closing;
}
app.on("before-quit", event => { if (!allowQuit) { event.preventDefault(); void close(); } });
app.on("will-quit", () => { receipt.stage = "will-quit"; persist(); });
app.on("quit", (_event, code) => { receipt.quitEventCode = code; receipt.stage = "quit"; persist(); });
app.on("window-all-closed", () => { void close(); });
// The explicit proof controller may close its own hidden window. This is a
// nonce-bound lifecycle signal, never inventory or migration authority.
const control = setInterval(() => {
  try {
    const request = JSON.parse(readFileSync(join(state, "close-request.json"), "utf8"));
    if (request.format === "archive-shell-control-v1" && request.owner === receipt.owner && request.action === "close") void close();
  } catch (error) { if (error.code !== "ENOENT" && !(error instanceof SyntaxError)) failure("control-read", error); }
}, 100);
control.unref();
app.whenReady().then(async () => {
  const net = require("node:net"), reservation = net.createServer();
  await new Promise((done, reject) => reservation.once("error", reject).listen(port, "127.0.0.1", done));
  await new Promise(done => reservation.close(done));
  if (closing) return;
  receipt.stage = "starting-sidecar";
  persist();
  const env = { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR, PATH: [join(process.env.SystemRoot, "System32"), join(process.env.SystemRoot, "System32/WindowsPowerShell/v1.0")].join(";"), TEMP: state, TMP: state, LOCALAPPDATA: state, APPDATA: state, USERPROFILE: state, SQLITE_USE_URI: "1", MTG_RUNTIME_OWNER: owner };
  child = spawn(join(bundle, process.platform === "win32" ? "runtime/node.exe" : "runtime/node"), [join(bundle, "apps/api/scripts/catalog-production-server.js"), input.checkpoint, input.pin, join(state, "backups"), join(state, "media"), String(port)], { cwd: state, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe", "ipc"] });
  const append = bytes => {
    const next = log + bytes.toString();
    if (next.length > 1024 * 1024) receipt.logTruncated = true;
    log = next.slice(-1024 * 1024);
  };
  child.stdout.on("data", append);
  child.stderr.on("data", append);
  terminal = new Promise(done => {
    child.once("error", error => done({ error: { code: error.code, message: error.message } }));
    child.once("close", (code, signal) => done({ code, signal }));
  });
  readySignal = new Promise(done => child.on("message", message => {
    if (message?.format !== "archive-owned-runtime-v1" || message.owner !== owner || message.port !== port) return;
    if (message.status === "ready") done(message);
    if (message.status === "failed") failure("sidecar-lifecycle", new Error("Owned runtime reported failed admission or drainage; inspect sidecar.log"));
  }));
  const ready = await Promise.race([
    readySignal,
    terminal.then(result => { throw Object.assign(new Error("Sidecar failed before readiness; inspect retained sidecar.log"), { code: result.error?.code ?? result.code, terminal: result }); }),
    timeout(30000, "timeout").then(value => { if (value === "timeout") throw new Error("Authored sidecar readiness deadline exceeded"); }),
  ]);
  if (closing) return;
  receipt.sidecar = { pid: child.pid, entry: "catalog-production-server.js", node: ready.runtime.node, abi: ready.runtime.abi, readyMs: ready.elapsedMs };
  terminal.then(result => { if (!closing) failure("sidecar-exit", Object.assign(new Error("Owned sidecar exited unexpectedly; inspect sidecar.log"), { code: result.code })); });
  session.defaultSession.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
  session.defaultSession.setPermissionCheckHandler(() => false);
  session.defaultSession.webRequest.onBeforeRequest({ urls: ["*://*/*"] }, (details, callback) => callback({ cancel: new URL(details.url).origin !== base }));
  window = new BrowserWindow({ width: 1280, height: 844, show: false, webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true, webSecurity: true } });
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  const restrict = event => { try { if (new URL(event.url).origin !== base) event.preventDefault(); } catch { event.preventDefault(); } };
  window.webContents.on("will-frame-navigate", restrict);
  window.webContents.on("will-redirect", restrict);
  window.on("close", event => { if (!allowQuit) { event.preventDefault(); void close(); } });
  await window.loadURL(base + "/#decks" + (input.reviewDeckId ? "/" + input.reviewDeckId : ""));
  if (input.reviewDeckId) {
    const deadline = performance.now() + 10000;
    while (!(await window.webContents.executeJavaScript('[...document.querySelectorAll("button")].some(button => button.textContent.trim() === "Copy / Export")'))) {
      if (closing) return;
      if (performance.now() >= deadline) throw new Error("Authored saved-deck UI did not become usable");
      await new Promise(done => setTimeout(done, 50));
    }
  }
  if (closing) return;
  const preferences = window.webContents.getLastWebPreferences();
  receipt.renderer = { url: window.webContents.getURL(), node: await window.webContents.executeJavaScript("typeof window.require"), sandbox: preferences.sandbox, nodeIntegration: preferences.nodeIntegration, contextIsolation: preferences.contextIsolation, webSecurity: preferences.webSecurity };
  if (closing) return;
  receipt.everReady = true;
  receipt.status = "ready";
  receipt.stage = "ready";
  receipt.firstLoadedMs = performance.now() - started;
  persist();
}).catch(error => failure(receipt.stage, error));
